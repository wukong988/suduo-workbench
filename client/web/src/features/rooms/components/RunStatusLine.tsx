import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentRunStatus, AgentRunSummaryDto } from "@suduo/cloud-contracts";
import { AtSignIcon, BotIcon, CheckIcon, ChevronRightIcon, ClockIcon, FilePenLineIcon, RotateCcwIcon, SquareIcon, WifiOffIcon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { settingsQuery } from "../../../app/queries.js";
import { reportFailure } from "../../../feedback/report.js";
import { formatDuration } from "../../../ui/format.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { showMessage } from "../../../ui/message.js";
import { useT } from "../../../i18n/provider.js";
import {
  agentTargetName,
  canRetryRun,
  canStopRun,
  isRunActive,
  remindKind,
  runContextText,
  runElapsedMs,
  runProgressText,
  runReasonText,
  runStatusLabel,
  runStatusText,
} from "../model.js";
import { newClientId, sendRoomMessage } from "../pending.js";
import { useRunProposals } from "../proposals.js";
import { RunProposalsChip } from "./ChangeProposalCard.js";
import { PhoneCardMoreMenu, type PhoneOverflowAction } from "./PhoneCardActions.js";
import { useRunAction } from "../queries.js";

/**
 * 被 @ 的 Agent 在消息下的一行状态（需求 4.7 第一层）：
 * 「陈思远 的 Codex · 排队中（前面还有 2 个）/ 执行中 · 查看了 6 个文件 / ✓ 已完成 · 摘要 / 失败 · 原因 / 已停止 / 离线，未执行」。
 * 点这一行打开话题面板；停止（触发人或所有者）、重试（触发人）按契约的授权显示。
 */
export function RunIcon({ status, className }: { status: AgentRunStatus; className?: string }) {
  const base = cn("size-3.5 shrink-0", className);
  switch (status) {
    case "queued":
      return <ClockIcon className={cn(base, "text-subtle-foreground")} aria-hidden="true" />;
    case "running":
      return <Spinner size="sm" className="text-primary" />;
    case "completed":
      return <CheckIcon className={cn(base, "text-success")} aria-hidden="true" />;
    case "failed":
      return <XIcon className={cn(base, "text-danger")} aria-hidden="true" />;
    case "stopped":
      return <SquareIcon className={cn(base, "text-subtle-foreground")} aria-hidden="true" />;
    case "offline":
      return <WifiOffIcon className={cn(base, "text-subtle-foreground")} aria-hidden="true" />;
  }
}

/** 这个标签页里已经提醒过的任务（按钮变成「已提醒」，不再重复发）。 */
const remindedRuns = new Set<string>();

/**
 * 所有者读不到 Lark 的那一行时，别人可以在这个话题里 @ 所有者提醒一下（需求 11.2「发起人能做的」，X5）：发一条普通消息，
 * 不另设机制；所有者那边另有侧栏提醒点与一次性提醒。只在近 24 小时的任务卡上给，提醒过的变成「已提醒」。
 */
function useRemindOwnerAction(run: AgentRunSummaryDto, meId: string | null) {
  const t = useT();
  const queryClient = useQueryClient();
  const user = useQuery(settingsQuery).data?.session?.user ?? null;
  const [sending, setSending] = useState(false);
  const [reminded, setReminded] = useState(() => remindedRuns.has(run.id));
  const kind = remindKind(run, meId);
  if (kind === null) return null;
  const owner = run.agent.owner;
  const label = reminded
    ? t.rooms.run.remindedButton
    : kind === "signed_out"
      ? t.rooms.run.remind(owner.displayName)
      : t.rooms.run.remindAccess(owner.displayName);
  const remind = async () => {
    setSending(true);
    const mention = `@${owner.displayName}`;
    try {
      await sendRoomMessage(queryClient, {
        clientId: newClientId(),
        roomId: run.roomId,
        threadRootId: run.threadRootId,
        body: kind === "signed_out" ? t.rooms.run.remindSignedOutBody(mention) : t.rooms.run.remindNoAccessBody(mention),
        mentions: [{ kind: "user", id: owner.id }],
        files: [],
        author: user === null ? null : { id: user.id, displayName: user.displayName },
        createdAt: new Date().toISOString(),
      });
      remindedRuns.add(run.id);
      setReminded(true);
      showMessage(t.rooms.run.reminded, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.rooms.run.remindFailed });
    } finally {
      setSending(false);
    }
  };
  return {
    owner,
    sending,
    reminded,
    label,
    ariaLabel: t.rooms.run.remindLabel(owner.displayName),
    trigger: () => void remind(),
  };
}

function RemindOwner({ run, meId }: { run: AgentRunSummaryDto; meId: string | null }) {
  const state = useRemindOwnerAction(run, meId);
  if (state === null) return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 px-1.5"
      loading={state.sending}
      disabled={state.reminded}
      aria-label={state.ariaLabel}
      data-testid="run-remind-owner"
      onClick={state.trigger}
    >
      {state.reminded ? <CheckIcon className="size-3" /> : <AtSignIcon className="size-3" />}
      {state.label}
    </Button>
  );
}

interface PhoneRunActionEntry {
  id: string;
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  onSelect(): void;
  renderPrimary(): ReactNode;
}

function PhoneRunActionBar({
  run,
  meId,
  extra,
}: {
  run: AgentRunSummaryDto;
  meId: string | null;
  extra?: readonly PhoneRunActionEntry[];
}) {
  const t = useT();
  const action = useRunAction();
  const remind = useRemindOwnerAction(run, meId);
  const busy = action.isPending && action.variables?.run.id === run.id;
  const targetName = agentTargetName(run, t);

  const entries: PhoneRunActionEntry[] = [...(extra ?? [])];
  if (canStopRun(run, meId)) {
    const onSelect = () => action.mutate({ run, action: "stop" });
    entries.push({
      id: "stop",
      label: t.rooms.run.stop,
      icon: <SquareIcon className="size-3.5" aria-hidden="true" />,
      onSelect,
      renderPrimary: () => (
        <Button
          key="stop"
          size="sm"
          variant="secondary"
          className="min-h-11 flex-1"
          loading={busy && action.variables?.action === "stop"}
          aria-label={t.rooms.run.stopLabel(targetName)}
          data-testid="run-stop"
          onClick={onSelect}
        >
          <SquareIcon className="size-3.5" />
          {t.rooms.run.stop}
        </Button>
      ),
    });
  }
  if (canRetryRun(run, meId)) {
    const onSelect = () => action.mutate({ run, action: "retry" });
    entries.push({
      id: "retry",
      label: t.rooms.run.retry,
      icon: <RotateCcwIcon className="size-3.5" aria-hidden="true" />,
      onSelect,
      renderPrimary: () => (
        <Button
          key="retry"
          size="sm"
          variant="secondary"
          className="min-h-11 flex-1"
          loading={busy && action.variables?.action === "retry"}
          aria-label={t.rooms.run.retryLabel(targetName)}
          data-testid="run-retry"
          onClick={onSelect}
        >
          <RotateCcwIcon className="size-3.5" />
          {t.rooms.run.retry}
        </Button>
      ),
    });
  }
  if (remind !== null) {
    entries.push({
      id: "remind",
      label: remind.label,
      icon: remind.reminded ? <CheckIcon className="size-3.5" aria-hidden="true" /> : <AtSignIcon className="size-3.5" aria-hidden="true" />,
      disabled: remind.reminded || remind.sending,
      onSelect: remind.trigger,
      renderPrimary: () => (
        <Button
          key="remind"
          size="sm"
          variant="secondary"
          className="min-h-11 flex-1"
          loading={remind.sending}
          disabled={remind.reminded}
          aria-label={remind.ariaLabel}
          data-testid="run-remind-owner"
          onClick={remind.trigger}
        >
          {remind.reminded ? <CheckIcon className="size-3.5" /> : <AtSignIcon className="size-3.5" />}
          {remind.label}
        </Button>
      ),
    });
  }

  if (entries.length === 0) return null;
  const primary = entries.slice(0, 2);
  const overflow: PhoneOverflowAction[] = entries.slice(2).map((entry) => ({
    id: entry.id,
    label: entry.label,
    icon: entry.icon,
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    onSelect: entry.onSelect,
  }));
  return (
    <div className="flex items-center gap-2">
      {primary.map((entry) => entry.renderPrimary())}
      <PhoneCardMoreMenu actions={overflow} />
    </div>
  );
}

function RunActions({ run, meId }: { run: AgentRunSummaryDto; meId: string | null }) {
  const t = useT();
  const action = useRunAction();
  const busy = action.isPending && action.variables?.run.id === run.id;
  const targetName = agentTargetName(run, t);
  return (
    <>
      <RemindOwner run={run} meId={meId} />
      {canStopRun(run, meId) ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-1.5"
          loading={busy && action.variables?.action === "stop"}
          aria-label={t.rooms.run.stopLabel(targetName)}
          data-testid="run-stop"
          onClick={() => action.mutate({ run, action: "stop" })}
        >
          <SquareIcon className="size-3" />
          {t.rooms.run.stop}
        </Button>
      ) : null}
      {canRetryRun(run, meId) ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-1.5"
          loading={busy && action.variables?.action === "retry"}
          aria-label={t.rooms.run.retryLabel(targetName)}
          data-testid="run-retry"
          onClick={() => action.mutate({ run, action: "retry" })}
        >
          <RotateCcwIcon className="size-3" />
          {t.rooms.run.retry}
        </Button>
      ) : null}
    </>
  );
}

export function RunStatusLine({ run, meId, onOpen }: { run: AgentRunSummaryDto; meId: string | null; onOpen(): void }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const { proposals } = useRunProposals(run.id);
  const status = runStatusText(run, t);
  // 外部讨论（X5）：「需求内容来自 X 的 Lark 权限」等跟在状态后面（R26）。
  const context = runContextText(run, t);
  const text = context === null ? status : `${status} · ${context}`;
  const name = agentTargetName(run, t);

  if (phone) {
    const pendingProposals = proposals.filter((proposal) => proposal.status === "pending").length;
    const proposalsExtra: PhoneRunActionEntry[] =
      proposals.length === 0
        ? []
        : [
            {
              id: "proposals",
              label: pendingProposals > 0 ? t.rooms.proposal.onRunPending(pendingProposals) : t.rooms.proposal.onRun(proposals.length),
              icon: <FilePenLineIcon className="size-3.5" aria-hidden="true" />,
              onSelect: onOpen,
              renderPrimary: () => (
                <Button
                  key="proposals"
                  size="sm"
                  variant="secondary"
                  className={cn("min-h-11 flex-1", pendingProposals > 0 && "text-primary-text")}
                  data-testid="run-proposals-chip"
                  onClick={onOpen}
                >
                  <FilePenLineIcon className="size-3.5" aria-hidden="true" />
                  {pendingProposals > 0 ? t.rooms.proposal.onRunPending(pendingProposals) : t.rooms.proposal.onRun(proposals.length)}
                </Button>
              ),
            },
          ];
    return (
      <div className="flex min-w-0 flex-col gap-2 text-small" data-testid="run-status" data-status={run.status} data-run-id={run.id}>
        <button
          type="button"
          className={cn(
            "inline-flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-left text-small outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
            run.status === "failed" ? "border-danger/40 text-danger" : "text-muted-foreground",
          )}
          aria-label={t.rooms.run.lineLabel(name, text)}
          onClick={onOpen}
        >
          <RunIcon status={run.status} />
          <BotIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            <span className="font-medium text-foreground">{name}</span>
            <span aria-hidden="true"> · </span>
            <span>{text}</span>
          </span>
          <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
        </button>
        <PhoneRunActionBar run={run} meId={meId} extra={proposalsExtra} />
      </div>
    );
  }

  return (
    <div className="mt-1 flex min-w-0 items-center gap-1 text-caption" data-testid="run-status" data-status={run.status} data-run-id={run.id}>
      <button
        type="button"
        className={cn(
          "inline-flex h-6 min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
          run.status === "failed" ? "text-danger" : "text-muted-foreground",
        )}
        aria-label={t.rooms.run.lineLabel(name, text)}
        onClick={onOpen}
      >
        <RunIcon status={run.status} />
        <BotIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <span className="shrink-0 font-medium text-foreground">{name}</span>
        <span aria-hidden="true">·</span>
        <span className="min-w-0 truncate">{text}</span>
        <ChevronRightIcon className="size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
      </button>
      {/* 外部讨论（X6）：这次任务提了几个改动提案，点开话题看。 */}
      <RunProposalsChip run={run} onOpen={onOpen} />
      <RunActions run={run} meId={meId} />
    </div>
  );
}

/** 每秒走一次的「现在」：只在任务执行中时启用。 */
export function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return active ? now : Date.now();
}

/** 话题面板里的任务状态卡（需求 4.7 第二层）：状态、用时、「查看详情」。 */
export function RunCard({ run, meId, onViewDetail }: { run: AgentRunSummaryDto; meId: string | null; onViewDetail(): void }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const now = useTicker(run.status === "running");
  const elapsed = runElapsedMs(run, now);
  const context = runContextText(run, t);
  const detail =
    run.status === "running"
      ? runProgressText(run, t)
      : run.status === "completed"
        ? run.summary
        : run.status === "queued"
          ? run.queuePosition !== null && run.queuePosition > 0
            ? t.rooms.run.ahead(run.queuePosition)
            : null
          : runReasonText(run, t);

  if (phone) {
    const viewDetailAction: PhoneRunActionEntry = {
      id: "view-detail",
      label: t.rooms.run.viewDetail,
      icon: <ChevronRightIcon className="size-4" aria-hidden="true" />,
      onSelect: onViewDetail,
      renderPrimary: () => (
        <Button
          key="view-detail"
          size="sm"
          variant="primary"
          className="min-h-11 flex-1"
          onClick={onViewDetail}
          data-testid="run-view-detail"
        >
          {t.rooms.run.viewDetail}
          <ChevronRightIcon className="size-4" />
        </Button>
      ),
    };
    return (
      <div
        className={cn(
          "flex flex-col gap-2 rounded-md border bg-card px-3 py-2.5 text-small",
          run.status === "failed" ? "border-danger/40" : "border-border",
        )}
        data-testid="run-card"
        data-status={run.status}
        data-run-id={run.id}
      >
        <div className="flex min-w-0 items-center gap-2">
          <RunIcon status={run.status} />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{agentTargetName(run, t)}</span>
          <span className={cn("shrink-0 text-caption", run.status === "failed" ? "text-danger" : "text-muted-foreground")}>
            {run.stopRequested && isRunActive(run) ? t.rooms.run.stopping : runStatusLabel(run.status, t)}
          </span>
          {elapsed === null || elapsed < 1_000 ? null : (
            <span className="shrink-0 text-caption text-subtle-foreground">{t.rooms.run.elapsed(formatDuration(elapsed))}</span>
          )}
        </div>
        {detail === null || detail === "" ? null : (
          <p className="m-0 text-caption break-words text-muted-foreground">{detail}</p>
        )}
        {context === null ? null : (
          <p className="m-0 text-caption text-subtle-foreground" data-testid="run-context">
            {context}
          </p>
        )}
        <PhoneRunActionBar run={run} meId={meId} extra={[viewDetailAction]} />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-col gap-1 rounded-md border bg-card px-3 py-2 text-small",
        run.status === "failed" ? "border-danger/40" : "border-border",
      )}
      data-testid="run-card"
      data-status={run.status}
      data-run-id={run.id}
    >
      <div className="flex min-w-0 items-center gap-2">
        <RunIcon status={run.status} />
        <span className="min-w-0 truncate font-medium text-foreground">{agentTargetName(run, t)}</span>
        <span className={cn("shrink-0", run.status === "failed" ? "text-danger" : "text-muted-foreground")}>
          {run.stopRequested && isRunActive(run) ? t.rooms.run.stopping : runStatusLabel(run.status, t)}
        </span>
        {elapsed === null || elapsed < 1_000 ? null : (
          <span className="shrink-0 text-caption text-subtle-foreground">{t.rooms.run.elapsed(formatDuration(elapsed))}</span>
        )}
        <span className="flex-1" />
        <Button size="sm" variant="link" className="shrink-0 text-caption" onClick={onViewDetail} data-testid="run-view-detail">
          {t.rooms.run.viewDetail}
          <ChevronRightIcon className="size-3" />
        </Button>
      </div>
      {detail === null || detail === "" ? null : (
        <p className="m-0 text-caption break-words text-muted-foreground">{detail}</p>
      )}
      {context === null ? null : (
        <p className="m-0 text-caption text-subtle-foreground" data-testid="run-context">
          {context}
        </p>
      )}
      <div className="-ml-1.5 flex items-center gap-1 empty:hidden">
        <RunActions run={run} meId={meId} />
      </div>
    </div>
  );
}
