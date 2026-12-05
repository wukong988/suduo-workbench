import { useQuery, useQueryClient } from "@tanstack/react-query";
import { agentKindName, formatRequirementNumber, type AgentDto, type AgentShareDuration, type RoomDto } from "@suduo/cloud-contracts";
import { ROOM_SHAREABLE_AGENT_IDS, type MyRoomSessionDto } from "@suduo/client-contracts";
import { BotIcon, FolderGit2Icon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { requestProjectAction } from "../../../app/shell/shell-actions.js";
import { useTouchDevice } from "../../../app/touch.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import type { Messages } from "../../../i18n/messages/index.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { isUsable, localAgentsQuery, needsAttention } from "../../agents/queries.js";
import { useCloudFeature } from "../../requirements/cloud-features.js";
import { requirementKeys } from "../../requirements/keys.js";
import { api } from "../../../api/client.js";
import { findCachedRoom } from "../cache.js";
import { activeShares, agentLabel, agentName, expiresLabel, shareDurationOf } from "../model.js";
import {
  agentsQuery,
  myRoomSessionsQuery,
  selfAgentQuery,
  shareRequestsQuery,
  sharesQuery,
  useCloseSessionRoomShare,
  useCloseShare,
  useOpenShare,
  useRequestShare,
  useResolveShareRequest,
  useRemoveAgentKind,
  useShareAnotherAgent,
  useShareSessionToRoom,
  useUpdateSessionRoomShare,
} from "../queries.js";
import { readShareDuration, writeShareDuration } from "../share-prefs.js";

/**
 * 「共享 Agent」面板（需求 4.5 / 十一）：
 * - 我的 Agent：本机登记状态（没登记说明原因）、每家 Agent 共享到本房间的开关、共享本机其他 Agent（多 Agent S6）、
 *   时长（直到我关闭 / 2 小时 / 今天）、个人订阅的说明（ADR-0016，只告知）、本机正在为哪个房间执行、还有几个在排队；
 *   时长已共享时按共享读回，没共享时用上次选的档；
 * - 本房间已共享的 Agent（在线、到期时间）；
 * - 可申请的 Agent（别人的、在这里没共享的 →「申请共享」）；
 * - 我收到的待处理申请（开启 / 忽略）。
 */
const DURATIONS: readonly AgentShareDuration[] = ["until_closed", "two_hours", "today"];

function durationOptions(t: Messages): { value: AgentShareDuration; label: string }[] {
  return DURATIONS.map((value) => ({ value, label: t.rooms.share.duration[value] }));
}

/** compact：只留图标与数字（悬浮窗口窄时的标题栏），说明在 aria-label 与悬停提示里。 */
export function ShareAgentButton({ room, meId, compact = false }: { room: RoomDto; meId: string | null; compact?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const shares = useQuery(sharesQuery(room.id));
  const count = activeShares(shares.data?.items).length;
  const requests = useQuery(shareRequestsQuery(room.id));
  const incoming = (requests.data?.items ?? []).filter((item) => item.status === "pending" && item.agent.owner.id === meId).length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="secondary"
          className={compact ? "px-2" : undefined}
          title={compact ? t.rooms.share.button : undefined}
          data-testid="share-agent-button"
          aria-label={t.rooms.share.buttonLabel(count, incoming)}
        >
          <BotIcon />
          {compact ? null : t.rooms.share.button}
          {count > 0 ? <span className="text-subtle-foreground">{count}</span> : null}
          {incoming > 0 ? <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" /> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-[min(640px,80vh)] w-[380px] overflow-y-auto p-0"
        onInteractOutside={(event) => {
          // 确认共享会话的弹窗挂在 body 上：点弹窗时不要把外层面板关掉。
          if (document.querySelector('[data-testid="share-session-confirm-dialog"]') !== null) event.preventDefault();
        }}
      >
        <ShareAgentPanel room={room} meId={meId} />
      </PopoverContent>
    </Popover>
  );
}

export function ShareAgentPanel({
  room,
  meId,
  onBeforeProjectSettings,
}: {
  room: RoomDto;
  meId: string | null;
  /** 去项目设置之前（手机上先关掉共享面板，免得两层全屏面板叠在一起）。 */
  onBeforeProjectSettings?(): void;
}) {
  const t = useT();
  const sessionSharesSupported = useCloudFeature("session_shares_v1");
  const shares = useQuery(sharesQuery(room.id));
  const agents = useQuery(agentsQuery);
  const requests = useQuery(shareRequestsQuery(room.id));
  const requestShare = useRequestShare(room.id);
  const resolve = useResolveShareRequest(room.id);
  const [preferredDuration, setPreferredDuration] = useState<AgentShareDuration>(readShareDuration);
  const [incomingDuration, setIncomingDuration] = useState<AgentShareDuration>(readShareDuration);
  const updatePreferredDuration = (next: AgentShareDuration) => {
    setPreferredDuration(next);
    writeShareDuration(next);
  };
  const active = activeShares(shares.data?.items);
  const pending = (requests.data?.items ?? []).filter((item) => item.status === "pending");
  const incoming = pending.filter((item) => item.agent.owner.id === meId && item.requester.id !== meId);
  const requestedByMe = new Set(pending.filter((item) => item.requester.id === meId).map((item) => item.agent.id));
  const requestable = (agents.data?.items ?? []).filter(
    (agent) =>
      agent.owner.id !== meId &&
      ROOM_SHAREABLE_AGENT_IDS.includes(agent.kind) &&
      !active.some((share) => share.agent.id === agent.id),
  );
  const archived = room.archivedAt !== null;

  return (
    <div className="flex flex-col divide-y divide-border" data-testid="share-agent-panel">
      <MyAgentSection
        room={room}
        meId={meId}
        preferredDuration={preferredDuration}
        onPreferredDurationChange={updatePreferredDuration}
        {...(onBeforeProjectSettings === undefined ? {} : { onBeforeProjectSettings })}
      />

      {sessionSharesSupported ? (
        <MySessionsSection
          room={room}
          meId={meId}
          preferredDuration={preferredDuration}
          onPreferredDurationChange={updatePreferredDuration}
        />
      ) : null}

      <section className="flex flex-col gap-2 px-4 py-3" aria-labelledby={`shared-${room.id}`}>
        <h3 id={`shared-${room.id}`} className="m-0 text-small font-semibold">{t.rooms.share.sharedHere}</h3>
        {shares.isPending ? <Skeleton className="h-8 w-full" /> : null}
        {shares.isError ? (
          <p className="m-0 text-caption text-danger" role="alert">{t.rooms.share.sharesLoadFailed(classifyFailure(shares.error).message)}</p>
        ) : null}
        {shares.isSuccess && active.length === 0 ? (
          <p className="m-0 text-caption text-subtle-foreground">{t.rooms.share.noneShared}</p>
        ) : null}
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {active.map((share) => (
            <li key={share.id} className="flex items-center gap-2 text-small" data-testid="shared-agent-row" data-agent-id={share.agent.id}>
              <OnlineDot online={share.agent.online} />
              <span className="min-w-0 flex-1 truncate">{agentLabel(share.agent, t)}</span>
              <span className="shrink-0 text-caption text-subtle-foreground">
                {share.agent.online ? t.rooms.agent.available : t.rooms.agent.offline} · {expiresLabel(share.expiresAt, undefined, t)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      {incoming.length === 0 ? null : (
        <section className="flex flex-col gap-2 px-4 py-3" aria-labelledby={`incoming-${room.id}`}>
          <h3 id={`incoming-${room.id}`} className="m-0 text-small font-semibold">{t.rooms.share.incomingTitle}</h3>
          <SegmentedControl
            size="sm"
            aria-label={t.rooms.share.incomingDurationLabel}
            value={incomingDuration}
            onValueChange={(next) => {
              setIncomingDuration(next);
              writeShareDuration(next);
            }}
            options={durationOptions(t)}
          />
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {incoming.map((item) => (
              <li key={item.id} className="flex items-center gap-2 text-small" data-testid="incoming-share-request">
                <span className="min-w-0 flex-1">
                  {t.rooms.share.incomingRequest(item.requester.displayName, <span key="agent" className="font-medium">{agentName(item.agent, t)}</span>)}
                </span>
                <Button
                  size="sm"
                  variant="primary"
                  className="max-md:min-h-11"
                  loading={resolve.isPending && resolve.variables?.requestId === item.id && resolve.variables.action === "accept"}
                  onClick={() => resolve.mutate({ requestId: item.id, action: "accept", duration: incomingDuration })}
                >
                  {t.rooms.share.accept}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={() => resolve.mutate({ requestId: item.id, action: "ignore" })}
                >
                  {t.rooms.share.ignore}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="flex flex-col gap-2 px-4 py-3" aria-labelledby={`requestable-${room.id}`}>
        <h3 id={`requestable-${room.id}`} className="m-0 text-small font-semibold">{t.rooms.share.requestableTitle}</h3>
        {agents.isPending ? <Skeleton className="h-8 w-full" /> : null}
        {agents.isError ? (
          <RegionError
            kind={classifyFailure(agents.error).kind}
            message={t.rooms.share.agentsLoadFailed(classifyFailure(agents.error).message)}
            busy={agents.isFetching}
            onRetry={() => void agents.refetch()}
          />
        ) : null}
        {agents.isSuccess && requestable.length === 0 ? (
          <p className="m-0 text-caption text-subtle-foreground">{t.rooms.share.noneRequestable}</p>
        ) : null}
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {requestable.map((agent) => (
            <RequestableRow
              key={agent.id}
              agent={agent}
              requested={requestedByMe.has(agent.id)}
              disabled={archived}
              busy={requestShare.isPending && requestShare.variables === agent.id}
              onRequest={() => requestShare.mutate(agent.id)}
            />
          ))}
        </ul>
      </section>
    </div>
  );
}

function RequestableRow({
  agent,
  requested,
  disabled,
  busy,
  onRequest,
}: {
  agent: AgentDto;
  requested: boolean;
  disabled: boolean;
  busy: boolean;
  onRequest(): void;
}) {
  const t = useT();
  const label = agentLabel(agent, t);
  return (
    <li className="flex items-center gap-2 text-small" data-testid="requestable-agent-row" data-agent-id={agent.id}>
      <OnlineDot online={agent.online} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <Button
        size="sm"
        variant="ghost"
        className="max-md:min-h-11"
        disabled={requested || disabled}
        loading={busy}
        aria-label={requested ? t.rooms.share.requestedLabel(label) : t.rooms.share.requestLabel(label)}
        onClick={onRequest}
      >
        {requested ? t.rooms.share.requested : t.rooms.share.request}
      </Button>
    </li>
  );
}

function OnlineDot({ online }: { online: boolean }) {
  return (
    <span
      className={cn("size-2 shrink-0 rounded-full", online ? "bg-success" : "border border-border-strong bg-transparent")}
      aria-hidden="true"
    />
  );
}

function MyAgentSection({
  room,
  meId,
  preferredDuration,
  onPreferredDurationChange,
  onBeforeProjectSettings,
}: {
  room: RoomDto;
  meId: string | null;
  preferredDuration: AgentShareDuration;
  onPreferredDurationChange(next: AgentShareDuration): void;
  onBeforeProjectSettings?(): void;
}) {
  const t = useT();
  const text = t.rooms.share.myAgent;
  // 触屏没有悬停：开关旁的风险说明直接写出来，不只靠 Tooltip（手机端对等修复 F5）。
  const touchLike = useTouchDevice();
  const phoneTier = useLayoutTier() === "phone";
  const queryClient = useQueryClient();
  const self = useQuery(selfAgentQuery);
  const shares = useQuery(sharesQuery(room.id));
  const mappings = useQuery({
    queryKey: requirementKeys.mappings,
    queryFn: () => api.listRequirementsMappings(),
    staleTime: 60_000,
  });
  const open = useOpenShare(room.id);
  const close = useCloseShare(room.id);
  const shareAnother = useShareAnotherAgent(room.id);
  const removeKind = useRemoveAgentKind();
  // 多 Agent S6：本机登记的每一家各一行；老本机服务只给 agent 一个。
  const mine = self.data === undefined ? [] : (self.data.agents ?? (self.data.agent === null ? [] : [self.data.agent]));
  // 讨论与会话互通：共享会话正在使用的种类不能删除；旧本机服务不返回此字段。
  const sessionShareKinds = new Set(self.data?.sessionShareKinds ?? []);
  const myShares = activeShares(shares.data?.items).filter((share) => mine.some((agent) => agent.id === share.agent.id));
  const shareOf = (agent: AgentDto) => myShares.find((share) => share.agent.id === agent.id);
  // 选中的档：改时长的请求在路上时显示要改成的；已共享按共享读回（面板每次打开都对得上）；没共享用上次选的。
  const firstShare = myShares[0];
  const duration: AgentShareDuration =
    open.isPending && open.variables !== undefined
      ? open.variables.duration
      : firstShare !== undefined
        ? shareDurationOf(firstShare.expiresAt)
        : preferredDuration;
  const mapped = mappings.data?.items.some((item) => item.remoteProjectId === room.projectId) ?? true;
  const archived = room.archivedAt !== null;
  const busy = open.isPending || close.isPending || shareAnother.isPending || removeKind.isPending;
  const ready = self.data?.status === "ready" && mine.length > 0;

  const toggle = (agent: AgentDto, next: boolean) => {
    const share = shareOf(agent);
    if (next) open.mutate({ agentId: agent.id, duration });
    else if (share !== undefined) close.mutate(share.id);
  };

  const changeDuration = (next: AgentShareDuration) => {
    onPreferredDurationChange(next);
    // 已经共享着的都按新时长重开（服务端合并成改时长，不新建）。
    for (const share of myShares) open.mutate({ agentId: share.agent.id, duration: next });
  };

  const activeRun = self.data?.activeRun ?? null;
  const activeCount = self.data?.activeRuns?.length ?? (activeRun === null ? 0 : 1);
  const activeRoom = activeRun === null ? undefined : activeRun.roomId === room.id ? room : findCachedRoom(queryClient, activeRun.roomId);

  return (
    <section className="flex flex-col gap-2.5 px-4 py-3" aria-labelledby={`my-agent-${room.id}`} data-testid="my-agent-section">
      <h3 id={`my-agent-${room.id}`} className="m-0 text-small font-semibold">{text.title}</h3>
      {self.isPending ? <Skeleton className="h-9 w-full" /> : null}
      {self.isError ? (
        <RegionError
          kind={classifyFailure(self.error).kind}
          message={text.loadFailed(classifyFailure(self.error).message)}
          busy={self.isFetching}
          onRetry={() => void self.refetch()}
        />
      ) : null}
      {self.isSuccess && !ready ? (
        <p className="m-0 rounded-md bg-muted px-3 py-2 text-caption text-muted-foreground" data-testid="my-agent-unavailable" data-status={self.data.status}>
          {self.data.status === "unregistered" ? text.unregistered(self.data.message) : text.unavailable(self.data.message)}
        </p>
      ) : null}
      {!ready ? null : (
        <>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {mine.map((agent) => {
              // ADR-0026 R4：做不到「讨论里的任务读不到 SuDuo 数据目录」的种类（如 OpenCode）不能共享：开关只能关、不能开，并写明原因。
              const blocked = !ROOM_SHAREABLE_AGENT_IDS.includes(agent.kind);
              const usedBySessionShare = sessionShareKinds.has(agent.kind);
              const currentShare = shareOf(agent);
              // 只为共享会话登记、本身做不到只读的种类不能当共享 Agent 用，不显示共享开关。
              const showSwitch = !(usedBySessionShare && blocked && currentShare === undefined);
              return (
              <li key={agent.id} className="flex flex-wrap items-center gap-2 text-small" data-testid="my-agent-row" data-agent-kind={agent.kind}>
                <OnlineDot online={agent.online} />
                <span className="min-w-0 flex-1 truncate">{agentLabel(agent, t)}</span>
                {/* 其他家在哪个房间都没共享着、也没有共享会话在用时可以去掉（停止登记）；Codex 是本机默认登记的。 */}
                {agent.kind !== "codex" && currentShare === undefined && agent.activeShareCount === 0 && !usedBySessionShare ? (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="max-md:size-11"
                    disabled={busy}
                    aria-label={text.removeLabel(agentLabel(agent, t))}
                    title={text.removeLabel(agentLabel(agent, t))}
                    data-testid="my-agent-remove"
                    onClick={() => removeKind.mutate(agent.kind)}
                  >
                    <XIcon />
                  </Button>
                ) : null}
                {/* 悬停提示共享的本机边界（2026-10-18 用户定：先提示、不限制）；读屏经 aria-describedby 读到同一段话。 */}
                {showSwitch ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Switch
                        checked={currentShare !== undefined}
                        disabled={busy || archived || meId === null || (blocked && currentShare === undefined)}
                        aria-label={text.switchLabel(agentLabel(agent, t))}
                        aria-describedby={`share-risk-${room.id}`}
                        data-testid="my-agent-switch"
                        onCheckedChange={(next) => toggle(agent, next)}
                      />
                    </TooltipTrigger>
                    <TooltipContent className="max-w-[320px]" data-testid="my-agent-switch-tip">{text.switchRiskTip}</TooltipContent>
                  </Tooltip>
                ) : null}
                {usedBySessionShare ? (
                  <p className="m-0 basis-full text-caption text-muted-foreground" data-testid="my-agent-session-share-in-use">
                    {text.sessionShareInUse}
                  </p>
                ) : null}
                {blocked ? (
                  <p className="m-0 basis-full text-caption text-muted-foreground" data-testid="my-agent-not-shareable">
                    {text.notShareableNote(agentLabel(agent, t))}
                  </p>
                ) : null}
              </li>
              );
            })}
          </ul>
          <ShareAnotherAgent
            registeredKinds={mine.map((agent) => agent.kind)}
            disabled={busy || archived || meId === null}
            onPick={(kind) => shareAnother.mutate({ kind, duration })}
          />
          <SegmentedControl
            size="sm"
            aria-label={text.durationLabel}
            data-testid="share-duration"
            value={duration}
            onValueChange={changeDuration}
            options={durationOptions(t).map((option) => ({ ...option, disabled: busy || archived }))}
          />
          <p className="m-0 text-caption text-subtle-foreground" data-testid="my-agent-share-state">
            {firstShare === undefined
              ? text.notShared(t.rooms.share.duration[duration])
              : text.shared(expiresLabel(firstShare.expiresAt, undefined, t))}
          </p>
          <p className="m-0 text-caption text-subtle-foreground" data-testid="my-agent-subscription-note">{text.subscriptionNote}</p>
          <span id={`share-risk-${room.id}`} className={touchLike || phoneTier ? "text-caption text-subtle-foreground" : "sr-only"} data-testid="my-agent-risk-tip">
            {text.switchRiskTip}
          </span>
          {mapped ? null : (
            <div className="flex flex-col gap-1.5 rounded-md bg-warning-soft px-3 py-2 text-caption text-foreground" data-testid="my-agent-no-mapping">
              <span>{text.noMapping}</span>
              <Button
                size="sm"
                variant="secondary"
                className="self-start max-md:h-11"
                onClick={() => {
                  onBeforeProjectSettings?.();
                  requestProjectAction("manage");
                }}
              >
                <FolderGit2Icon />
                {text.linkFolder}
              </Button>
            </div>
          )}
          {activeRun === null ? null : (
            <p className="m-0 text-caption text-muted-foreground" data-testid="my-agent-active-run">
              {/* 不同话题同时执行（2026-10-23）：好几个在跑时写个数。 */}
              {activeCount > 1 ? text.activeRuns(activeCount, self.data?.queuedRuns ?? 0) : text.activeRun(activeRoom?.name ?? null, self.data?.queuedRuns ?? 0)}
            </p>
          )}
          {activeRun === null && (self.data?.queuedRuns ?? 0) > 0 ? (
            <p className="m-0 text-caption text-muted-foreground">{text.queued(self.data?.queuedRuns ?? 0)}</p>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * 「共享本机的其他 Agent…」（多 Agent S6）：列出本机装了、做得到只读、还没登记的各家；不能用的灰显并写明状态。
 * 云端不认多种 Agent（没有 agent_kinds_v2）时不显示，只能共享 Codex。
 */
function ShareAnotherAgent({
  registeredKinds,
  disabled,
  onPick,
}: {
  registeredKinds: readonly string[];
  disabled: boolean;
  onPick(kind: string): void;
}) {
  const t = useT();
  const text = t.rooms.share.myAgent;
  const supported = useCloudFeature("agent_kinds_v2");
  const local = useQuery({ ...localAgentsQuery, enabled: supported });
  if (!supported) return null;
  const candidates = (local.data?.agents ?? []).filter(
    (agent) => agent.runtimeAvailable && agent.readOnlyCapable && !registeredKinds.includes(agent.id),
  );
  if (candidates.length === 0) return null;
  return (
    <AdaptiveMenu modal={false}>
      <AdaptiveMenuTrigger asChild>
        <Button size="sm" variant="ghost" className="self-start max-md:min-h-11" disabled={disabled} aria-label={text.shareAnotherLabel} data-testid="share-another-agent">
          <PlusIcon />
          {text.shareAnother}
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="start" title={text.shareAnother} className="w-56">
        {candidates.map((agent) => (
          <AdaptiveMenuItem
            key={agent.id}
            disabled={!isUsable(agent) || agent.roomShareable === false}
            data-testid={`share-another-${agent.id}`}
            onSelect={() => onPick(agent.id)}
          >
            {/* 需要登录等也能共享（A3：不拒绝），名字后写上状态；没装、停用、做不到「读不到 SuDuo 数据目录」（ADR-0026 R4）的不能选。 */}
            {agent.roomShareable === false
              ? text.notShareable(agent.displayName)
              : isUsable(agent) && !needsAttention(agent)
                ? agent.displayName
                : text.anotherNotReady(
                    agent.displayName,
                    agent.enabled ? t.agents.section.status[agent.status] : t.agents.section.reason.disabled,
                  )}
          </AdaptiveMenuItem>
        ))}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}

/**
 * 共享面板的「我的会话」一节（讨论与会话互通 C1）：列出本机当前项目里没归档的主会话。
 * 打开开关前弹确认框写明四条说明；打开后可直接在行内改共享名（失焦保存）；时长沿用面板的时长选择和 share-prefs。
 */
function MySessionsSection({
  room,
  meId,
  preferredDuration,
  onPreferredDurationChange,
}: {
  room: RoomDto;
  meId: string | null;
  preferredDuration: AgentShareDuration;
  onPreferredDurationChange(next: AgentShareDuration): void;
}) {
  const t = useT();
  const text = t.rooms.share.mySessions;
  const mySessions = useQuery(myRoomSessionsQuery(room.id));
  const shareSession = useShareSessionToRoom(room.id);
  const updateShare = useUpdateSessionRoomShare(room.id);
  const closeShare = useCloseSessionRoomShare(room.id);
  const [confirming, setConfirming] = useState<MyRoomSessionDto | null>(null);

  const sessions = (mySessions.data?.items ?? []).filter((item) => !item.archived);
  const listedShares = sessions.flatMap((item) => (item.share !== null && item.share.active && item.share.listed ? [item.share] : []));
  const firstListed = listedShares[0];
  const duration: AgentShareDuration =
    shareSession.isPending && shareSession.variables !== undefined
      ? shareSession.variables.duration
      : updateShare.isPending && updateShare.variables?.duration !== undefined
        ? updateShare.variables.duration
        : firstListed?.remote !== undefined && firstListed.remote !== null
          ? shareDurationOf(firstListed.remote.expiresAt)
          : preferredDuration;
  const archived = room.archivedAt !== null;
  const busy = shareSession.isPending || updateShare.isPending || closeShare.isPending;

  const changeDuration = (next: AgentShareDuration) => {
    onPreferredDurationChange(next);
    for (const share of listedShares) updateShare.mutate({ shareId: share.id, duration: next });
  };

  return (
    <section className="flex flex-col gap-2.5 px-4 py-3" aria-labelledby={`my-sessions-${room.id}`} data-testid="my-sessions-section">
      <h3 id={`my-sessions-${room.id}`} className="m-0 text-small font-semibold">{text.title}</h3>
      {mySessions.isPending ? <Skeleton className="h-9 w-full" /> : null}
      {mySessions.isError ? (
        <RegionError
          kind={classifyFailure(mySessions.error).kind}
          message={text.loadFailed(classifyFailure(mySessions.error).message)}
          busy={mySessions.isFetching}
          onRetry={() => void mySessions.refetch()}
        />
      ) : null}
      {mySessions.isSuccess && sessions.length === 0 ? (
        <p className="m-0 text-caption text-subtle-foreground">{text.empty}</p>
      ) : null}
      {sessions.length > 0 ? (
        <>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {sessions.map((item) => (
              <MySessionRow
                key={item.sessionId}
                item={item}
                disabled={busy || archived || meId === null}
                onRequestOpen={() => setConfirming(item)}
                onClose={(shareId) => closeShare.mutate(shareId)}
                onRename={(shareId, name) => updateShare.mutate({ shareId, name })}
              />
            ))}
          </ul>
          <SegmentedControl
            size="sm"
            aria-label={text.durationLabel}
            data-testid="my-sessions-duration"
            value={duration}
            onValueChange={changeDuration}
            options={durationOptions(t).map((option) => ({ ...option, disabled: busy || archived }))}
          />
        </>
      ) : null}

      <AlertDialog open={confirming !== null} onOpenChange={(next) => { if (!next) setConfirming(null); }}>
        <AlertDialogContent data-testid="share-session-confirm-dialog">
          {confirming === null ? null : (
            <>
              <AlertDialogTitle>{text.confirm.title(confirming.title)}</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="flex flex-col gap-2 text-small text-muted-foreground">
                  <p className="m-0 font-medium text-foreground">{text.confirm.intro}</p>
                  <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                    <li>{text.confirm.pointPermissions}</li>
                    <li>{text.confirm.pointHistory}</li>
                    <li>{text.confirm.pointServer}</li>
                    <li>{text.confirm.pointQuota(agentKindName(confirming.agentId))}</li>
                  </ul>
                </div>
              </AlertDialogDescription>
              <AlertDialogFooter>
                <AlertDialogCancel data-testid="share-session-confirm-cancel">{text.confirm.cancel}</AlertDialogCancel>
                <AlertDialogAction
                  tone="primary"
                  data-testid="share-session-confirm-submit"
                  onClick={() => {
                    const target = confirming;
                    setConfirming(null);
                    shareSession.mutate({ sessionId: target.sessionId, duration, listed: true });
                  }}
                >
                  {text.confirm.submit}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function MySessionRow({
  item,
  disabled,
  onRequestOpen,
  onClose,
  onRename,
}: {
  item: MyRoomSessionDto;
  disabled: boolean;
  onRequestOpen(): void;
  onClose(shareId: string): void;
  onRename(shareId: string, name: string): void;
}) {
  const t = useT();
  const text = t.rooms.share.mySessions;
  const listedShare = item.share !== null && item.share.active && item.share.listed ? item.share : null;
  const currentName = listedShare?.remote?.name ?? item.title;
  const [draftName, setDraftName] = useState(currentName);

  useEffect(() => {
    setDraftName(currentName);
  }, [currentName]);

  const commitName = () => {
    if (listedShare === null) return;
    const trimmed = draftName.trim();
    if (trimmed === "") {
      setDraftName(currentName);
      return;
    }
    if (trimmed !== currentName) onRename(listedShare.id, trimmed);
  };

  return (
    <li
      className="flex flex-col gap-1.5 text-small"
      data-testid="my-session-row"
      data-session-id={item.sessionId}
    >
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <Badge variant="default" className="h-4 shrink-0 px-1.5">{agentKindName(item.agentId)}</Badge>
          {item.requirement?.number != null ? (
            <span className="shrink-0 text-caption text-subtle-foreground">
              {formatRequirementNumber(item.requirement.number)}
            </span>
          ) : null}
          {listedShare === null ? (
            <span className="min-w-0 flex-1 truncate text-foreground" title={item.title}>{item.title}</span>
          ) : (
            <span className="shrink-0 text-caption text-subtle-foreground">
              {expiresLabel(listedShare.remote?.expiresAt ?? null, undefined, t)}
            </span>
          )}
        </div>
        <Switch
          checked={listedShare !== null}
          disabled={disabled}
          aria-label={text.switchLabel(item.title)}
          data-testid="my-session-switch"
          onCheckedChange={(next) => {
            if (next) onRequestOpen();
            else if (listedShare !== null) onClose(listedShare.id);
          }}
        />
      </div>
      {listedShare === null ? null : (
        <Input
          className="h-7 text-caption max-md:h-11 max-md:text-[16px]"
          value={draftName}
          disabled={disabled}
          placeholder={text.namePlaceholder}
          aria-label={text.nameLabel(item.title)}
          data-testid="my-session-name-input"
          onChange={(event) => setDraftName(event.target.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              setDraftName(currentName);
              event.currentTarget.blur();
            }
          }}
        />
      )}
    </li>
  );
}
