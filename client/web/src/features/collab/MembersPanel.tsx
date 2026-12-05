import type {
  DelegationDto,
  SessionContextUsageDto,
  SessionMembersDto,
  SessionMemberTaskDto,
} from "@suduo/client-contracts";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { api } from "../../api/client.js";
import { useT } from "../../i18n/provider.js";
import { formatDuration, formatRelativeTime } from "../../ui/format.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { delegationPhase, isLegacyDelegation, type DelegationPhase } from "../sessions/stream/delegation-phase.js";
import { VerdictSheet } from "./VerdictSheet.js";
import {
  agentAliasBadge,
  agentAvatarAppearance,
  computeContextUsage,
  deriveLeadStatus,
  deriveWorkerStatus,
  displayModelName,
  findEmptyMember,
  formatTokenCount,
  hasRunningDelegation,
  isActiveDelegationPhase,
  splitWorkerTasks,
  summarizeHistoryTasks,
  taskDiffStat,
  taskDisplayTitle,
  workerHeaderTarget,
  type SessionRouteSearch,
} from "./members-model.js";

/** 按组（上级会话 id）在内存里保留右侧成员栏的展开状态与滚动位置（D3：组内切换会话不丢失）。 */
interface MembersPanelGroupViewState {
  expandedWorkers: Map<string, boolean>;
  scrollTop: number;
}

const groupPanelViewStates = new Map<string, MembersPanelGroupViewState>();

function getOrCreateGroupViewState(leadSessionId: string): MembersPanelGroupViewState {
  let state = groupPanelViewStates.get(leadSessionId);
  if (state === undefined) {
    state = { expandedWorkers: new Map(), scrollTop: 0 };
    groupPanelViewStates.set(leadSessionId, state);
  }
  return state;
}

function readWorkerHistoryOpen(leadSessionId: string, agentId: string): boolean | undefined {
  return groupPanelViewStates.get(leadSessionId)?.expandedWorkers.get(agentId);
}

function saveWorkerHistoryOpen(leadSessionId: string, agentId: string, open: boolean): void {
  getOrCreateGroupViewState(leadSessionId).expandedWorkers.set(agentId, open);
}

function saveGroupScrollTop(leadSessionId: string, scrollTop: number): void {
  getOrCreateGroupViewState(leadSessionId).scrollTop = scrollTop;
}

/** 清理成员栏的组级视图状态（测试隔离用）。 */
export function resetMembersPanelViewState(): void {
  groupPanelViewStates.clear();
}

/** 成员查询的 React Query key。 */
export function sessionMembersQueryKey(sessionId: string) {
  return ["session-members", sessionId] as const;
}

/** 把成员数据写入同组上级会话和所有子会话的查询缓存，组内切任务时立即有数据、不闪加载态。 */
export function seedGroupMembersCache(
  queryClient: QueryClient,
  data: SessionMembersDto,
  sourceSessionId?: string,
): void {
  const sessionIds = new Set<string>([data.lead.sessionId]);
  for (const worker of data.workers) {
    for (const task of worker.tasks) {
      if (task.delegation.childSessionId !== null) {
        sessionIds.add(task.delegation.childSessionId);
      }
    }
  }
  for (const id of sessionIds) {
    if (id === sourceSessionId) continue;
    const key = sessionMembersQueryKey(id);
    if (queryClient.getQueryData<SessionMembersDto>(key) !== data) {
      queryClient.setQueryData<SessionMembersDto>(key, data);
    }
  }
}

/** 成员查询配置：有任务在跑或排队时 5 秒刷新，否则 30 秒。 */
export function sessionMembersQueryOptions(sessionId: string) {
  return {
    queryKey: sessionMembersQueryKey(sessionId),
    queryFn: ({ signal }: { signal: AbortSignal }) => api.sessionMembers(sessionId, { signal }),
    refetchInterval: (query: { state: { data: SessionMembersDto | undefined } }) =>
      hasRunningDelegation(query.state.data) ? 5_000 : 30_000,
  };
}

/**
 * 在 SessionRuntime 中同步成员数据（只在有 QueryClientProvider 时挂载），
 * 同时监听当前会话时间线里的委派签名变化以立即失效重取。
 */
export function SessionMembersSync({
  sessionId,
  delegationSignature,
  onData,
}: {
  sessionId: string;
  delegationSignature: string;
  onData(data: SessionMembersDto | null): void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery(sessionMembersQueryOptions(sessionId));
  const data = query.data ?? null;

  useEffect(() => {
    if (data !== null) {
      seedGroupMembersCache(queryClient, data, sessionId);
    }
    onData(data);
  }, [data, onData, queryClient, sessionId]);

  const previousSignature = useRef<string | null>(null);
  useEffect(() => {
    if (previousSignature.current === null) {
      previousSignature.current = delegationSignature;
      return;
    }
    if (previousSignature.current !== delegationSignature) {
      previousSignature.current = delegationSignature;
      void queryClient.invalidateQueries({ queryKey: sessionMembersQueryKey(sessionId) });
    }
  }, [delegationSignature, queryClient, sessionId]);

  return null;
}

/**
 * 会话页右侧栏「成员」面板（主理会话成员栏 R4 / R5）：
 * 总对话入口 → 主理（或发起）段 → 执行段（各执行 Agent 卡片、当前任务、历史任务）→ 栏底说明。
 */
export function MembersPanel({
  sessionId,
  activeSessionId = sessionId,
  selectedMember = null,
  routeSearch = {},
  delegationSignature,
}: {
  /** 用于拉取成员接口的会话 ID（主理会话或任一委派子会话）。 */
  sessionId: string;
  /** 当前浏览器打开的会话 ID，用于计算高亮。 */
  activeSessionId?: string;
  /** 地址参数 `?member=<agentId>`，非空时高亮该成员卡片头。 */
  selectedMember?: string | null;
  /** 地址栏原有的 filter / source 参数，点击切换成员或任务时原样带上。 */
  routeSearch?: SessionRouteSearch;
  /** 当前会话事件流中委派条目的状态签名，变化时立即失效重取。 */
  delegationSignature?: string;
}) {
  const t = useT();
  const text = t.collab.members;
  const queryClient = useQueryClient();
  const query = useQuery(sessionMembersQueryOptions(sessionId));
  const [diffDelegation, setDiffDelegation] = useState<DelegationDto | null>(null);

  // 独立使用 MembersPanel 时，时间线里的委派签名变了也立即重取。
  const previousSignature = useRef<string | undefined>(delegationSignature);
  useEffect(() => {
    if (delegationSignature === undefined) return;
    if (previousSignature.current !== delegationSignature) {
      previousSignature.current = delegationSignature;
      void queryClient.invalidateQueries({ queryKey: sessionMembersQueryKey(sessionId) });
    }
  }, [delegationSignature, queryClient, sessionId]);

  const data = query.data;
  const leadSessionId = data?.lead.sessionId ?? null;
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (data !== undefined) {
      seedGroupMembersCache(queryClient, data, sessionId);
    }
  }, [data, queryClient, sessionId]);

  useLayoutEffect(() => {
    if (leadSessionId === null) return;
    const container = scrollRef.current;
    if (container === null) return;
    const saved = groupPanelViewStates.get(leadSessionId);
    if (saved !== undefined) {
      container.scrollTop = saved.scrollTop;
    }
  }, [leadSessionId]);

  const anyRunning = hasRunningDelegation(data);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!anyRunning) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [anyRunning]);

  if (query.isPending && data === undefined) {
    return (
      <div className="flex flex-1 flex-col gap-3 p-3.5" data-testid="members-loading">
        <Skeleton className="h-14 rounded-md" />
        <Skeleton className="h-24 rounded-md" />
        <Skeleton className="h-28 rounded-md" />
      </div>
    );
  }

  if (query.isError && data === undefined) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center" data-testid="members-error">
        <p className="m-0 text-small text-muted-foreground">{text.loadFailed}</p>
        <Button size="sm" variant="secondary" onClick={() => void query.refetch()}>
          {text.retry}
        </Button>
      </div>
    );
  }

  if (data === undefined) return null;

  const { lead, workers, delegationCount } = data;
  const activeEmptyMember = findEmptyMember(data, selectedMember)?.agentId ?? null;
  const viewingEmptyMember = activeEmptyMember !== null;
  const viewingMainThread = !viewingEmptyMember && activeSessionId === lead.sessionId;
  const leadStatus = deriveLeadStatus(lead);
  const leadAvatar = agentAvatarAppearance(lead.agentId, lead.agentName);
  const leadModel = displayModelName(lead.model);
  const leadSectionLabel = lead.workMode === "solo" ? text.sectionInitiator : text.sectionLead;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="members-panel">
      <div
        ref={scrollRef}
        data-testid="members-scroll-container"
        onScroll={(event) => saveGroupScrollTop(lead.sessionId, event.currentTarget.scrollTop)}
        className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 py-3"
      >
        {/* 1. 总对话入口 */}
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: lead.sessionId }}
          search={routeSearch}
          data-testid="members-main-thread"
          data-active={viewingMainThread ? "true" : "false"}
          aria-current={viewingMainThread ? "page" : undefined}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-md border px-2.5 py-2 text-left no-underline transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
            viewingMainThread
              ? "border-primary bg-primary-soft"
              : "border-border bg-card hover:bg-muted",
          )}
        >
          <span
            className={cn(
              "inline-flex size-6.5 shrink-0 items-center justify-center rounded-sm",
              viewingMainThread ? "bg-card text-primary-text" : "bg-muted text-muted-foreground",
            )}
            aria-hidden="true"
          >
            <MessagesSquareIcon className="size-3.5" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-small font-semibold leading-[18px] text-foreground">
              {text.mainThread}
            </span>
            <span className="truncate text-caption leading-[17px] text-subtle-foreground">
              {text.mainThreadSub(lead.title || t.conversation.untitled, delegationCount)}
            </span>
          </span>
          {viewingMainThread ? (
            <span
              className="inline-flex h-5 shrink-0 items-center rounded-xs bg-card px-1.5 text-[11.5px] font-medium text-primary-text"
              data-testid="members-main-viewing"
            >
              {text.viewing}
            </span>
          ) : null}
        </Link>

        {/* 2. 主理（或发起）段 */}
        <section className="flex flex-col gap-2" aria-label={leadSectionLabel} data-testid="members-lead-section">
          <div className="flex items-center justify-between px-0.5 text-caption font-medium text-subtle-foreground">
            <span data-testid="members-lead-heading">{leadSectionLabel}</span>
            <span>1</span>
          </div>
          <div className="overflow-hidden rounded-md border border-border bg-card">
            <Link
              to="/sessions/$sessionId"
              params={{ sessionId: lead.sessionId }}
              search={routeSearch}
              data-testid="members-lead-card"
              className="group/lead flex flex-col gap-1.5 px-3 py-2.5 text-left no-underline transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-[11.5px] font-semibold", leadAvatar.className)}
                  aria-hidden="true"
                >
                  {leadAvatar.letter}
                </span>
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-small font-semibold text-foreground group-hover/lead:text-primary-text">
                    {lead.agentName}
                  </span>
                  {leadModel === null ? null : (
                    <span className="truncate font-mono text-[11.5px] leading-4 text-subtle-foreground">
                      {leadModel}
                    </span>
                  )}
                </div>
                <LeadStatusBadge status={leadStatus} />
              </div>
              {lead.running && lead.activity !== null && lead.activity.trim() !== "" ? (
                <div className="flex items-baseline gap-1 text-caption leading-[18px] text-muted-foreground" data-testid="members-lead-activity">
                  <span className="shrink-0 text-subtle-foreground">{text.activityLabel}</span>
                  <span className="min-w-0 truncate">{lead.activity}</span>
                </div>
              ) : null}
              <ContextBar usage={lead.contextUsage} owner="lead" />
            </Link>
          </div>
        </section>

        {/* 3. 执行段 */}
        {workers.length > 0 ? (
          <section className="flex flex-col gap-2" aria-label={text.sectionWorkers} data-testid="members-workers-section">
            <div className="flex items-center justify-between px-0.5 text-caption font-medium text-subtle-foreground">
              <span>{text.sectionWorkers}</span>
              <span>{workers.length}</span>
            </div>
            {workers.map((worker) => (
              <WorkerCard
                key={`${lead.sessionId}:${worker.agentId}`}
                worker={worker}
                leadSessionId={lead.sessionId}
                leadRunning={lead.running}
                activeSessionId={activeSessionId}
                selectedMember={activeEmptyMember}
                routeSearch={routeSearch}
                now={now}
                onViewChanges={setDiffDelegation}
              />
            ))}
          </section>
        ) : null}
      </div>

      {/* 4. 栏底说明 */}
      <div className="shrink-0 border-t border-border bg-card px-3.5 py-2 text-caption leading-[17px] text-subtle-foreground" data-testid="members-footer">
        {text.footer}
      </div>

      {diffDelegation === null ? null : (
        <VerdictSheet delegation={diffDelegation} onClose={() => setDiffDelegation(null)} />
      )}
    </div>
  );
}

function LeadStatusBadge({ status }: { status: "running" | "approval" | "idle" }) {
  const text = useT().collab.members.leadStatus;
  if (status === "running") {
    return (
      <Badge variant="primary" data-testid="members-lead-status" data-status="running">
        <span className="size-1.5 animate-breathe-soft rounded-full bg-primary" aria-hidden="true" />
        {text.running}
      </Badge>
    );
  }
  if (status === "approval") {
    return (
      <Badge variant="warning" data-testid="members-lead-status" data-status="approval">
        <span className="size-1.5 animate-blink rounded-full bg-warning" aria-hidden="true" />
        {text.approval}
      </Badge>
    );
  }
  return (
    <Badge variant="neutral" data-testid="members-lead-status" data-status="idle">
      {text.idle}
    </Badge>
  );
}

function WorkerStatusBadge({ status }: { status: "running" | "awaiting" | "idle" }) {
  const text = useT().collab.members.workerStatus;
  if (status === "running") {
    return (
      <Badge variant="primary" data-testid="members-worker-status" data-status="running">
        <Spinner size="sm" />
        {text.running}
      </Badge>
    );
  }
  if (status === "awaiting") {
    return (
      <Badge variant="warning" data-testid="members-worker-status" data-status="awaiting">
        <ClockIcon className="size-3" aria-hidden="true" />
        {text.awaiting}
      </Badge>
    );
  }
  return (
    <Badge variant="neutral" data-testid="members-worker-status" data-status="idle">
      {text.idle}
    </Badge>
  );
}

/** owner：这条用量属于主理还是执行 Agent（testid 固定，按 data-owner 区分，gate-c 不收新的动态 testid）。 */
function ContextBar({ usage, owner }: { usage: SessionContextUsageDto | null; owner: "lead" | "worker" }) {
  const t = useT();
  const computed = computeContextUsage(usage);
  if (computed === null) return null;
  const fillClass =
    computed.tone === "danger" ? "bg-danger" : computed.tone === "warning" ? "bg-warning" : "bg-primary";
  return (
    <div
      className="flex items-center gap-2 text-[11.5px] text-subtle-foreground"
      title={t.workbench.composer.context.title(
        computed.percent,
        formatTokenCount(computed.usedTokens),
        formatTokenCount(computed.contextWindow),
      )}
      data-testid="members-context"
      data-owner={owner}
    >
      <span className="shrink-0">{t.collab.members.contextLabel}</span>
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted-strong">
        <div className={cn("h-full rounded-full", fillClass)} style={{ width: `${String(computed.percent)}%` }} />
      </div>
      <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{computed.percent}%</span>
    </div>
  );
}

function WorkerCard({
  worker,
  leadSessionId,
  leadRunning,
  activeSessionId,
  selectedMember,
  routeSearch,
  now,
  onViewChanges,
}: {
  worker: SessionMembersDto["workers"][number];
  leadSessionId: string;
  leadRunning: boolean;
  activeSessionId: string;
  selectedMember: string | null;
  routeSearch: SessionRouteSearch;
  now: number;
  onViewChanges(delegation: DelegationDto): void;
}) {
  const t = useT();
  const text = t.collab.members;
  const status = deriveWorkerStatus(worker.tasks, leadRunning);
  const { current, history } = splitWorkerTasks(worker.tasks, leadRunning);
  const avatar = agentAvatarAppearance(worker.agentId, worker.agentName);
  const alias = agentAliasBadge(worker.agentId, worker.agentName);
  const model = displayModelName(worker.modelKey);
  const headTarget = workerHeaderTarget(leadSessionId, worker, leadRunning, routeSearch);
  const headHighlighted = selectedMember !== null && selectedMember === worker.agentId;
  const viewingEmptyMember = selectedMember !== null && selectedMember !== "";

  // 正在查看某条历史任务时默认展开历史任务，让用户直接看到高亮的那一行；否则恢复同组记忆的展开状态。
  const viewingHistory =
    !viewingEmptyMember &&
    history.some((task) => task.delegation.childSessionId !== null && task.delegation.childSessionId === activeSessionId);
  const [historyOpen, setHistoryOpen] = useState(
    () => (viewingHistory ? true : (readWorkerHistoryOpen(leadSessionId, worker.agentId) ?? false)),
  );
  useEffect(() => {
    if (viewingHistory) {
      setHistoryOpen(true);
      saveWorkerHistoryOpen(leadSessionId, worker.agentId, true);
    }
  }, [leadSessionId, viewingHistory, worker.agentId]);

  const toggleHistory = () => {
    setHistoryOpen((prev) => {
      const next = !prev;
      saveWorkerHistoryOpen(leadSessionId, worker.agentId, next);
      return next;
    });
  };

  const headContextUsage = current?.contextUsage ?? null;

  return (
    <div
      className="overflow-hidden rounded-md border border-border bg-card"
      data-testid="members-worker-card"
      data-agent-id={worker.agentId}
    >
      {/* 卡片头 */}
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: headTarget.sessionId }}
        search={headTarget.search}
        data-testid="members-worker-head"
        data-active={headHighlighted ? "true" : "false"}
        aria-current={headHighlighted ? "page" : undefined}
        className={cn(
          "group/head flex flex-col gap-1.5 px-3 py-2.5 text-left no-underline transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          headHighlighted
            ? "bg-primary-soft shadow-[inset_3px_0_0_var(--primary)]"
            : "hover:bg-muted",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-[11.5px] font-semibold", avatar.className)}
            aria-hidden="true"
          >
            {avatar.letter}
          </span>
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-small font-semibold text-foreground group-hover/head:text-primary-text">
                {worker.agentName}
              </span>
              {alias === null ? null : (
                <span className="inline-flex h-[17px] shrink-0 items-center rounded-xs bg-muted px-1 font-mono text-[11px] text-muted-foreground">
                  {alias}
                </span>
              )}
            </div>
            {model === null ? null : (
              <span className="truncate font-mono text-[11.5px] leading-4 text-subtle-foreground">
                {model}
              </span>
            )}
          </div>
          <WorkerStatusBadge status={status} />
        </div>
        <ContextBar usage={headContextUsage} owner="worker" />
      </Link>

      {/* 当前任务 / 尚未派发任务 */}
      {current === null ? (
        <div className="border-t border-border bg-background px-3 py-2 text-caption text-subtle-foreground" data-testid="members-worker-idle-note">
          {text.noTasks}
        </div>
      ) : (
        <CurrentTaskRow
          task={current}
          leadRunning={leadRunning}
          active={!viewingEmptyMember && current.delegation.childSessionId !== null && activeSessionId === current.delegation.childSessionId}
          routeSearch={routeSearch}
          now={now}
        />
      )}

      {/* 历史任务折叠块 */}
      {history.length > 0 ? (
        <HistorySection
          history={history}
          open={historyOpen}
          onToggle={toggleHistory}
          leadRunning={leadRunning}
          activeSessionId={viewingEmptyMember ? null : activeSessionId}
          routeSearch={routeSearch}
          onViewChanges={onViewChanges}
        />
      ) : null}
    </div>
  );
}

function CurrentTaskRow({
  task,
  leadRunning,
  active,
  routeSearch,
  now,
}: {
  task: SessionMemberTaskDto;
  leadRunning: boolean;
  active: boolean;
  routeSearch: SessionRouteSearch;
  now: number;
}) {
  const t = useT();
  const text = t.collab.members;
  const { delegation } = task;
  const phase = delegationPhase(delegation, leadRunning);
  const title = taskDisplayTitle(delegation);
  const taskType = delegation.brief?.taskType ?? null;
  const isolated = delegation.workspace?.mode === "isolated";
  const diff = taskDiffStat(delegation);
  const ctx = computeContextUsage(task.contextUsage);
  const endMs = delegation.finishedAt ?? (isActiveDelegationPhase(phase) || task.running ? now : delegation.updatedAt);
  const durationMs = endMs > delegation.createdAt ? endMs - delegation.createdAt : null;
  const childSessionId = delegation.childSessionId;

  const content = (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        <TaskPhaseIcon phase={phase} />
        <span className={cn("min-w-0 flex-1 truncate text-small text-foreground", active ? "font-semibold" : "font-medium")}>
          {title}
        </span>
        <Badge variant={active ? "primary" : "outline"} data-testid="members-current-tag">
          {active ? text.viewingTask : text.currentTask}
        </Badge>
      </div>
      {taskType !== null || isolated ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-[19px] text-[11.5px] text-muted-foreground">
          {taskType === null ? null : (
            <Badge variant="neutral" className="h-[18px] text-[11px]">
              {t.acceptance.taskType[taskType]}
            </Badge>
          )}
          {isolated ? (
            <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[11px] text-subtle-foreground" data-testid="members-task-branch">
              <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{text.isolatedBranch(delegation.workspace?.branch ?? null)}</span>
            </span>
          ) : null}
        </div>
      ) : null}
      {diff !== null || durationMs !== null || ctx !== null ? (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[19px] text-[11.5px] text-subtle-foreground">
          {diff === null ? null : (
            <span className="font-mono" data-testid="members-task-diff">
              <span className="text-diff-add-fg">+{diff.additions}</span>{" "}
              <span className="text-diff-del-fg">−{diff.deletions}</span>
            </span>
          )}
          {diff !== null && (durationMs !== null || ctx !== null) ? <span aria-hidden="true">·</span> : null}
          {durationMs === null ? null : <span>{text.elapsed(formatDuration(durationMs))}</span>}
          {durationMs !== null && ctx !== null ? <span aria-hidden="true">·</span> : null}
          {ctx === null ? null : <span>{text.contextShort(ctx.percent)}</span>}
        </div>
      ) : null}
    </>
  );

  const rowClass = cn(
    "flex w-full flex-col gap-1 border-t border-border px-3 py-2 text-left no-underline transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
    active
      ? "bg-primary-soft shadow-[inset_3px_0_0_var(--primary)]"
      : "bg-background hover:bg-muted",
  );

  if (childSessionId === null) {
    return (
      <div
        className={cn(rowClass, "opacity-75 hover:bg-background")}
        data-testid="members-current-task"
        data-delegation-id={delegation.id}
        data-active="false"
        title={t.collab.delegation.childDeleted}
      >
        {content}
      </div>
    );
  }

  return (
    <Link
      to="/sessions/$sessionId"
      params={{ sessionId: childSessionId }}
      search={routeSearch}
      className={rowClass}
      data-testid="members-current-task"
      data-delegation-id={delegation.id}
      data-active={active ? "true" : "false"}
      aria-current={active ? "page" : undefined}
    >
      {content}
    </Link>
  );
}

function HistorySection({
  history,
  open,
  onToggle,
  leadRunning,
  activeSessionId,
  routeSearch,
  onViewChanges,
}: {
  history: readonly SessionMemberTaskDto[];
  open: boolean;
  onToggle(): void;
  leadRunning: boolean;
  activeSessionId: string | null;
  routeSearch: SessionRouteSearch;
  onViewChanges(delegation: DelegationDto): void;
}) {
  const t = useT();
  const text = t.collab.members;
  const counts = summarizeHistoryTasks(history, leadRunning);
  const summaryParts = [
    counts.awaiting > 0 ? text.historySummary.awaiting(counts.awaiting) : null,
    counts.adopted > 0 ? text.historySummary.adopted(counts.adopted) : null,
    counts.discarded > 0 ? text.historySummary.discarded(counts.discarded) : null,
    counts.stopped > 0 ? text.historySummary.stopped(counts.stopped) : null,
  ].filter((part): part is string => part !== null);

  return (
    <div data-testid="members-history-block">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 border-t border-border bg-card px-3 py-1.5 text-left text-caption text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        aria-expanded={open}
        data-testid="members-history-toggle"
        onClick={onToggle}
      >
        <ChevronRightIcon
          className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", open && "rotate-90")}
          aria-hidden="true"
        />
        <span>{text.historyTitle}</span>
        <span className="font-mono text-subtle-foreground">{history.length}</span>
        {summaryParts.length > 0 ? (
          <span className="ml-auto truncate text-[11.5px] text-subtle-foreground">
            {summaryParts.join(" · ")}
          </span>
        ) : null}
      </button>
      {open ? (
        <ul
          className="m-0 flex list-none flex-col gap-0.5 border-t border-border bg-background p-1.5"
          data-testid="members-history-list"
        >
          {history.map((task) => (
            <HistoryTaskRow
              key={task.delegation.id}
              task={task}
              leadRunning={leadRunning}
              active={activeSessionId !== null && task.delegation.childSessionId === activeSessionId}
              routeSearch={routeSearch}
              onViewChanges={onViewChanges}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function HistoryTaskRow({
  task,
  leadRunning,
  active,
  routeSearch,
  onViewChanges,
}: {
  task: SessionMemberTaskDto;
  leadRunning: boolean;
  active: boolean;
  routeSearch: SessionRouteSearch;
  onViewChanges(delegation: DelegationDto): void;
}) {
  const t = useT();
  const text = t.collab.members;
  const { delegation } = task;
  const phase = delegationPhase(delegation, leadRunning);
  const title = taskDisplayTitle(delegation);
  const taskType = delegation.brief?.taskType ?? null;
  const diff = taskDiffStat(delegation);
  const ctx = computeContextUsage(task.contextUsage);
  const when = formatRelativeTime(delegation.finishedAt ?? delegation.updatedAt);
  const childSessionId = delegation.childSessionId;
  const canInspectDiff = !isLegacyDelegation(delegation);
  // 手机：状态徽标常显，「打开 / 看改动」放在行下面一排（够大、不靠悬停；手机端对等修复 F3）。
  const phone = useLayoutTier() === "phone";

  const inner = (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        <TaskPhaseIcon phase={phase} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground">
          {title}
        </span>
        <span className={cn("shrink-0", !phone && "transition-opacity group-hover/hist:opacity-0 group-focus-within/hist:opacity-0 touch:opacity-0")}>
          <HistoryPhaseBadge delegation={delegation} phase={phase} />
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[18px] text-[11.5px] text-subtle-foreground">
        {taskType === null ? null : <span>{t.acceptance.taskType[taskType]}</span>}
        {taskType !== null && (diff !== null || when !== "" || ctx !== null) ? <span aria-hidden="true">·</span> : null}
        {diff === null ? null : (
          <span className="font-mono">
            <span className="text-diff-add-fg">+{diff.additions}</span>{" "}
            <span className="text-diff-del-fg">−{diff.deletions}</span>
          </span>
        )}
        {diff !== null && (when !== "" || ctx !== null) ? <span aria-hidden="true">·</span> : null}
        {when === "" ? null : <span>{when}</span>}
        {when !== "" && ctx !== null ? <span aria-hidden="true">·</span> : null}
        {ctx === null ? null : <span>{text.contextShort(ctx.percent)}</span>}
      </div>
    </>
  );

  return (
    <li
      className={cn(
        "group/hist relative rounded-sm transition-colors",
        active
          ? "bg-primary-soft shadow-[inset_3px_0_0_var(--primary)]"
          : "hover:bg-muted",
      )}
      data-testid="members-history-item"
      data-delegation-id={delegation.id}
      data-active={active ? "true" : "false"}
    >
      {childSessionId === null ? (
        <div className={cn("flex flex-col gap-0.5 px-2 py-1.5 opacity-75", !phone && "touch:pr-28")} title={t.collab.delegation.childDeleted}>
          {inner}
        </div>
      ) : (
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: childSessionId }}
          search={routeSearch}
          data-testid="members-history-link"
          aria-current={active ? "page" : undefined}
          className={cn(
            "flex flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring",
            phone ? "min-h-11 py-2" : "touch:pr-28",
          )}
        >
          {inner}
        </Link>
      )}
      {/* 悬停操作：「打开」「看改动」 */}
      <div
        className={cn(
          phone
            ? "flex items-center gap-2 px-2 pb-2 pl-[26px] [&>*]:h-11! [&>*]:flex-1 [&>*]:justify-center [&>*]:text-small!"
            : "pointer-events-none absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1 rounded-sm px-1 py-0.5 opacity-0 transition-opacity group-hover/hist:pointer-events-auto group-hover/hist:opacity-100 group-focus-within/hist:pointer-events-auto group-focus-within/hist:opacity-100 touch:pointer-events-auto touch:opacity-100",
          !phone && (active ? "bg-primary-soft" : "bg-muted"),
        )}
        data-testid="members-history-actions"
      >
        {childSessionId === null ? null : (
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: childSessionId }}
            search={routeSearch}
            data-testid="members-history-open"
            className="inline-flex h-[22px] items-center rounded-[5px] border border-border-strong bg-card px-1.5 text-[11.5px] font-medium whitespace-nowrap text-foreground no-underline shadow-raised outline-none hover:border-primary hover:bg-popover-hover hover:text-primary-text focus-visible:ring-2 focus-visible:ring-ring"
          >
            {text.openTask}
          </Link>
        )}
        {canInspectDiff ? (
          <button
            type="button"
            data-testid="members-history-diff"
            onClick={(event) => {
              event.stopPropagation();
              onViewChanges(delegation);
            }}
            className="inline-flex h-[22px] items-center rounded-[5px] border border-border-strong bg-card px-1.5 text-[11.5px] font-medium whitespace-nowrap text-foreground shadow-raised outline-none hover:border-primary hover:bg-popover-hover hover:text-primary-text focus-visible:ring-2 focus-visible:ring-ring"
          >
            {text.viewChanges}
          </button>
        ) : childSessionId === null ? null : (
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: childSessionId }}
            search={routeSearch}
            data-testid="members-history-diff"
            className="inline-flex h-[22px] items-center rounded-[5px] border border-border-strong bg-card px-1.5 text-[11.5px] font-medium whitespace-nowrap text-foreground no-underline shadow-raised outline-none hover:border-primary hover:bg-popover-hover hover:text-primary-text focus-visible:ring-2 focus-visible:ring-ring"
          >
            {text.viewChanges}
          </Link>
        )}
      </div>
    </li>
  );
}

function TaskPhaseIcon({ phase }: { phase: DelegationPhase }) {
  if (phase === "running" || phase === "rework") {
    return <Spinner size="sm" className="shrink-0 text-primary-text" />;
  }
  if (phase === "awaiting" || phase === "unverdicted") {
    return <ClockIcon className="size-3 shrink-0 text-warning" aria-hidden="true" />;
  }
  if (phase === "queued") {
    return <ClockIcon className="size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />;
  }
  if (phase === "adopt" || phase === "takeover" || phase === "done") {
    return <CheckIcon className="size-3 shrink-0 text-success" strokeWidth={2.4} aria-hidden="true" />;
  }
  if (phase === "failed" || phase === "interrupted") {
    return <TriangleAlertIcon className="size-3 shrink-0 text-danger" aria-hidden="true" />;
  }
  return <span className="inline-block size-2 shrink-0 rounded-full border border-subtle-foreground" aria-hidden="true" />;
}

function HistoryPhaseBadge({ delegation, phase }: { delegation: DelegationDto; phase: DelegationPhase }) {
  const t = useT();
  const more = t.acceptance;
  const label =
    phase === "rework"
      ? more.card.phase.rework(delegation.reworkRounds)
      : phase === "awaiting" || phase === "unverdicted" || phase === "done"
        ? more.card.phase[phase]
        : phase === "adopt" || phase === "takeover" || phase === "discard"
          ? more.verdictDone[phase]
          : t.collab.delegation.status[phase];
  const variant =
    phase === "adopt" || phase === "takeover" || phase === "done"
      ? "success"
      : phase === "awaiting" || phase === "unverdicted"
        ? "warning"
        : phase === "failed" || phase === "interrupted"
          ? "danger"
          : phase === "running" || phase === "rework"
            ? "primary"
            : "neutral";
  return <Badge variant={variant}>{label}</Badge>;
}
