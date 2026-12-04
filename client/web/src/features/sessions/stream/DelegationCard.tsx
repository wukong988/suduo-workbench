import { Link } from "@tanstack/react-router";
import type { DelegationDto, DelegationFactsDto, DelegationIssueDto } from "@suduo/client-contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CornerDownLeftIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  HandIcon,
  MoreHorizontalIcon,
  RotateCcwIcon,
  SplitIcon,
  SquareIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import { api } from "../../../api/client.js";
import { reportFailure } from "../../../feedback/report.js";
import { useT } from "../../../i18n/provider.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { Markdown } from "../../../ui/markdown.js";
import { RedoDialog } from "../../collab/RedoDialog.js";
import { StallNote } from "../../collab/StallNote.js";
import { VerdictSheet } from "../../collab/VerdictSheet.js";
import { delegationPhase, factsNeedAttention, isLegacyDelegation, opensByDefault, type DelegationPhase } from "./delegation-phase.js";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

type Busy = "stop" | "handback" | "submit" | "continue" | "takeover" | "revert" | null;

/**
 * 发起会话里的委派卡片（多 Agent 协作 S8；主理与执行 4.15 / 4.16）。
 *
 * 一行：Agent、任务、改动量、状态。点开是派工单、核实结果（SuDuo 量的）、交回单（自述）、结论与问题，以及人能做的操作
 * （每个状态都有出口，R17）。卡片不自己展开、不叫人（R28）：派出去的活由发起 Agent 自己管；只有人自己派、
 * 结果在等人点「让原 Agent 继续」的委派照旧展开（`opensByDefault`）。
 */
export function DelegationCard({ delegation, leadRunning = false }: { delegation: DelegationDto; leadRunning?: boolean }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.collab.delegation;
  const more = t.acceptance.card;
  const phase = delegationPhase(delegation, leadRunning);
  // null = 人没动过，按 opensByDefault（基本都是收着的）。
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? opensByDefault(delegation, phase);
  const [busy, setBusy] = useState<Busy>(null);
  const [sheet, setSheet] = useState(false);
  const [redo, setRedo] = useState(false);
  const active = phase === "queued" || phase === "running" || phase === "rework";
  const waiting = active && delegation.pendingApprovals > 0;
  const facts = delegation.facts ?? null;
  const issues = delegation.issues ?? [];
  const child = delegation.childSessionId;
  const finished = !active;
  // 这个功能之前记下的卡片：没有派工单、核实结果这些，也不给验收的入口。
  const legacy = isLegacyDelegation(delegation);
  const stopped = phase === "failed" || phase === "cancelled" || phase === "interrupted";
  const hasFiles = facts !== null && facts.files.length > 0;
  const workspace = delegation.workspace ?? null;
  const merge = delegation.merge ?? null;
  const apart = workspace !== null && workspace.mode === "isolated";

  const run = async (kind: Exclude<Busy, null>) => {
    setBusy(kind);
    try {
      if (kind === "stop") await api.cancelDelegation(delegation.id);
      else if (kind === "handback") await api.handbackDelegation(delegation.id);
      else if (kind === "takeover") await api.verdictDelegation(delegation.id, { verdict: "takeover" });
      else if (kind === "revert") await api.revertDelegationMerge(delegation.id);
      else await api.nudgeDelegation(delegation.id, kind);
    } catch (cause) {
      const title =
        kind === "stop"
          ? text.failures.stop
          : kind === "handback"
            ? text.failures.handback
            : kind === "takeover"
              ? t.acceptance.sheet.failed
              : kind === "revert"
                ? more.merge.revertFailed
                : more.failures.nudge;
      reportFailure(cause, { surface: "action", title });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className="rounded-md border border-border bg-card data-[flash=true]:animate-flash data-[flash=true]:ring-2 data-[flash=true]:ring-ring"
      data-testid="delegation-card"
      data-delegation-id={delegation.id}
      data-status={delegation.status}
      data-phase={phase}
    >
      <header className="flex min-h-9 flex-wrap items-center gap-2 px-3 py-1.5 text-small">
        <button
          type="button"
          className="inline-flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={open}
          aria-label={open ? more.collapse : more.expand}
          data-testid="delegation-toggle"
          onClick={() => setToggled(!open)}
        >
          {open ? <ChevronDownIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" /> : <ChevronRightIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />}
          <SplitIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <span className="shrink-0 font-medium text-foreground">{text.title(delegation.agentName)}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={delegation.task}>
            {delegation.task}
          </span>
        </button>
        {waiting ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-caption text-warning" data-testid="delegation-waiting">
            <HandIcon className="size-3" aria-hidden="true" />
            {text.waitingApproval(delegation.pendingApprovals)}
          </span>
        ) : null}
        {active ? (
          <span className="shrink-0 text-caption">
            <StallNote stall={delegation.stalled} />
          </span>
        ) : null}
        {finished && facts !== null && hasFiles ? (
          <span className="shrink-0 font-mono text-caption text-subtle-foreground" data-testid="delegation-stat">
            {more.facts.files(facts.files.length)} <span className="text-diff-add-fg">+{facts.additions}</span> <span className="text-diff-del-fg">−{facts.deletions}</span>
          </span>
        ) : null}
        {finished && (factsNeedAttention(facts) || merge?.state === "conflict") ? (
          <TriangleAlertIcon className="size-3.5 shrink-0 text-warning" aria-label={merge?.state === "conflict" ? more.merge.phaseConflict : more.attention} data-testid="delegation-attention" />
        ) : null}
        <PhaseBadge delegation={delegation} phase={phase} />
        {/* 收着的时候也够得着的两个出口：打开子会话、停止。其余操作点开再看。 */}
        {active ? (
          <Button size="icon-sm" variant="ghost" loading={busy === "stop"} aria-label={text.stop} title={text.stop} data-testid="delegation-stop" onClick={() => void run("stop")}>
            <SquareIcon />
          </Button>
        ) : null}
        {child === null ? null : (
          <Button asChild size="icon-sm" variant="ghost">
            <Link to="/sessions/$sessionId" params={{ sessionId: child }} aria-label={text.open} title={text.open} data-testid="delegation-open">
              <ExternalLinkIcon />
            </Link>
          </Button>
        )}
      </header>

      {open ? (
        <div className="flex flex-col gap-3 border-t border-border px-3 py-2.5 text-small" data-testid="delegation-body">
          {legacy ? null : <Steps phase={phase} merge={apart ? (merge?.state ?? "pending") : null} />}
          <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-subtle-foreground">
            <span>{delegation.origin === "user" ? text.fromUser : text.fromAgent}</span>
            {delegation.redoOf ? <span>{more.redoOf}</span> : null}
            {delegation.modelKey && !delegation.modelKey.startsWith("cli:") && delegation.modelKey !== "unknown" ? <span className="font-mono">{delegation.modelKey}</span> : null}
            {delegation.autoHandback ? <span>{text.autoHandback}</span> : null}
            {child === null ? <span>{text.childDeleted}</span> : null}
            {apart ? (
              <span data-testid="delegation-workspace">
                <span className="font-mono">{more.workspace.isolated(workspace.branch ?? "")}</span>
                {workspace.present ? null : ` · ${more.workspace.stowed}`}
              </span>
            ) : workspace?.note ? (
              <span data-testid="delegation-workspace">{more.workspace.sharedNote(workspace.note)}</span>
            ) : null}
          </p>
          {delegation.error === null ? null : <p className="m-0 text-caption text-danger">{text.error(delegation.error)}</p>}

          <Brief delegation={delegation} />
          {finished && facts !== null ? <Facts facts={facts} git={apart} /> : null}
          {finished && delegation.result !== null ? <Submission delegation={delegation} /> : null}
          {delegation.verdict == null && issues.length === 0 ? null : <Verdict delegation={delegation} issues={issues} />}
          {merge === null ? null : (
            <p
              className={cn("m-0 flex flex-wrap items-center gap-x-2 gap-y-1", merge.state === "conflict" ? "text-warning" : merge.state === "merged" ? "text-success" : "text-muted-foreground")}
              data-testid="delegation-merge"
              data-state={merge.state}
            >
              <span>
                {merge.state === "merged"
                  ? merge.files === 0
                    ? more.merge.mergedNothing
                    : more.merge.merged(merge.files)
                  : merge.state === "conflict"
                    ? merge.partial === true
                      ? more.merge.partial
                      : more.merge.conflict
                    : merge.state === "reverted"
                      ? more.merge.reverted
                      : more.merge.manual(merge.files)}
              </span>
              {merge.state === "conflict" && merge.conflicts.length > 0 ? <span className="break-all font-mono text-caption">{merge.conflicts.slice(0, 8).join("  ")}</span> : null}
              {merge.state === "merged" && merge.files > 0 ? (
                <Button size="sm" variant="ghost" loading={busy === "revert"} title={more.merge.revertHint} data-testid="delegation-revert-merge" onClick={() => void run("revert")}>
                  <RotateCcwIcon />
                  {more.merge.revert}
                </Button>
              ) : null}
            </p>
          )}
          {/* 指向这次委派的评审（需求 4.14）：谁评的、到哪一步、几条意见；细节在时间线的评审卡上。 */}
          {(delegation.reviews ?? []).map((review) => (
            <p key={review.id} className="m-0 text-muted-foreground" data-testid="delegation-review" data-status={review.status}>
              {more.review.line(review.agentName, t.collab.review.status[review.status] ?? review.status)}
              {review.status === "submitted" ? ` · ${review.findings === 0 ? more.review.noFindings : more.review.findings(review.findings, review.highest === null ? "" : (t.collab.review.severity[review.highest] ?? review.highest))}` : ""}
            </p>
          ))}
          {delegation.brief?.trial === true ? (
            <p className="m-0 text-muted-foreground" data-testid="delegation-trial">
              {more.trial}
            </p>
          ) : null}

          {phone ? (
            <MobileDelegationActions
              delegation={delegation}
              phase={phase}
              active={active}
              finished={finished}
              legacy={legacy}
              stopped={stopped}
              hasFiles={hasFiles}
              child={child}
              facts={facts}
              busy={busy}
              onRun={(kind) => void run(kind)}
              onOpenSheet={() => setSheet(true)}
              onOpenRedo={() => setRedo(true)}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {phase === "unverdicted" ? (
                <>
                  <Button size="sm" variant="primary" loading={busy === "handback"} data-testid="delegation-ask-lead" onClick={() => void run("handback")}>
                    <CornerDownLeftIcon />
                    {more.actions.askLead}
                  </Button>
                  <Button size="sm" variant="secondary" data-testid="delegation-decide" onClick={() => setSheet(true)}>
                    {more.actions.mine}
                  </Button>
                </>
              ) : null}
              {/* 结束了、结果还没交给发起 Agent（没开自动交回、重启打断、自动交回没发出去、人先下了结论）：都能手动交回。 */}
              {finished && phase !== "unverdicted" && !delegation.delivered && delegation.status !== "cancelled" ? (
                <Button size="sm" variant={phase === "done" ? "primary" : "secondary"} loading={busy === "handback"} data-testid="delegation-handback" onClick={() => void run("handback")}>
                  <CornerDownLeftIcon />
                  {text.handback}
                </Button>
              ) : null}
              {/* 返工满 2 轮：可以直接接手（需求 4.16，R16 只提示不拦）。 */}
              {phase === "rework" && delegation.reworkRounds >= 2 ? (
                <Button size="sm" variant="secondary" loading={busy === "takeover"} data-testid="delegation-takeover" onClick={() => void run("takeover")}>
                  {t.acceptance.verdict.takeover}
                </Button>
              ) : null}
              {phase === "done" && delegation.delivered ? <span className="text-caption text-subtle-foreground">{text.handedBack}</span> : null}
              {finished && !legacy && phase !== "unverdicted" && hasFiles ? (
                <Button size="sm" variant="secondary" data-testid="delegation-review" onClick={() => setSheet(true)}>
                  <FileDiffIcon />
                  {more.actions.review}
                </Button>
              ) : null}
              {finished && !legacy && phase !== "unverdicted" && !hasFiles ? (
                <Button size="sm" variant="ghost" data-testid="delegation-record" onClick={() => setSheet(true)}>
                  {more.actions.record}
                </Button>
              ) : null}
              {stopped && !legacy && child !== null ? (
                <Button size="sm" variant="secondary" loading={busy === "continue"} data-testid="delegation-resume" onClick={() => void run("continue")}>
                  {more.actions.resume}
                </Button>
              ) : null}
              {finished && child !== null && facts !== null && !facts.structuredSubmission && delegation.status === "completed" && delegation.verdict == null ? (
                <Button size="sm" variant="ghost" loading={busy === "submit"} data-testid="delegation-ask-submit" onClick={() => void run("submit")}>
                  {more.actions.askSubmit}
                </Button>
              ) : null}
              {!legacy && (phase === "discard" || stopped) ? (
                <Button size="sm" variant="ghost" data-testid="delegation-redo" onClick={() => setRedo(true)}>
                  <RotateCcwIcon />
                  {more.actions.redo}
                </Button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {sheet ? <VerdictSheet delegation={delegation} onClose={() => setSheet(false)} /> : null}
      {redo ? <RedoDialog delegation={delegation} onClose={() => setRedo(false)} /> : null}
    </section>
  );
}

/** 手机档委派卡操作条（技术设计 §三、原型 08）：只放 1–2 个主按钮，其余全部进「更多」底部面板。 */
function MobileDelegationActions({
  delegation,
  phase,
  active,
  finished,
  legacy,
  stopped,
  hasFiles,
  child,
  facts,
  busy,
  onRun,
  onOpenSheet,
  onOpenRedo,
}: {
  delegation: DelegationDto;
  phase: DelegationPhase;
  active: boolean;
  finished: boolean;
  legacy: boolean;
  stopped: boolean;
  hasFiles: boolean;
  child: string | null;
  facts: DelegationFactsDto | null;
  busy: Busy;
  onRun(kind: Exclude<Busy, null>): void;
  onOpenSheet(): void;
  onOpenRedo(): void;
}) {
  const t = useT();
  const text = t.collab.delegation;
  const more = t.acceptance.card;

  type CardAction = {
    id: string;
    label: string;
    variant: "primary" | "secondary";
    icon?: ReactNode;
    loading?: boolean;
    toSessionId?: string;
    onSelect?: () => void;
  };
  const actions: CardAction[] = [];

  if (phase === "unverdicted") {
    actions.push({
      id: "ask-lead",
      label: more.actions.askLead,
      variant: "primary",
      icon: <CornerDownLeftIcon className="size-4" aria-hidden="true" />,
      loading: busy === "handback",
      onSelect: () => onRun("handback"),
    });
    actions.push({
      id: "decide",
      label: more.actions.mine,
      variant: "secondary",
      onSelect: onOpenSheet,
    });
  }
  if (finished && phase !== "unverdicted" && !delegation.delivered && delegation.status !== "cancelled") {
    actions.push({
      id: "handback",
      label: text.handback,
      variant: phase === "done" ? "primary" : "secondary",
      icon: <CornerDownLeftIcon className="size-4" aria-hidden="true" />,
      loading: busy === "handback",
      onSelect: () => onRun("handback"),
    });
  }
  if (finished && !legacy && phase !== "unverdicted" && hasFiles) {
    actions.push({
      id: "review",
      label: more.actions.review,
      variant: actions.length === 0 ? "primary" : "secondary",
      icon: <FileDiffIcon className="size-4" aria-hidden="true" />,
      onSelect: onOpenSheet,
    });
  }
  if (child !== null) {
    actions.push({
      id: "open-child",
      label: text.open,
      variant: "secondary",
      icon: <ExternalLinkIcon className="size-4" aria-hidden="true" />,
      toSessionId: child,
    });
  }
  if (active) {
    actions.push({
      id: "stop",
      label: text.stop,
      variant: "secondary",
      icon: <SquareIcon className="size-4" aria-hidden="true" />,
      loading: busy === "stop",
      onSelect: () => onRun("stop"),
    });
  }
  if (phase === "rework" && delegation.reworkRounds >= 2) {
    actions.push({
      id: "takeover",
      label: t.acceptance.verdict.takeover,
      variant: "secondary",
      loading: busy === "takeover",
      onSelect: () => onRun("takeover"),
    });
  }
  if (finished && !legacy && phase !== "unverdicted" && !hasFiles) {
    actions.push({
      id: "record",
      label: more.actions.record,
      variant: "secondary",
      onSelect: onOpenSheet,
    });
  }
  if (stopped && !legacy && child !== null) {
    actions.push({
      id: "resume",
      label: more.actions.resume,
      variant: "secondary",
      loading: busy === "continue",
      onSelect: () => onRun("continue"),
    });
  }
  if (finished && child !== null && facts !== null && !facts.structuredSubmission && delegation.status === "completed" && delegation.verdict == null) {
    actions.push({
      id: "ask-submit",
      label: more.actions.askSubmit,
      variant: "secondary",
      loading: busy === "submit",
      onSelect: () => onRun("submit"),
    });
  }
  if (!legacy && (phase === "discard" || stopped)) {
    actions.push({
      id: "redo",
      label: more.actions.redo,
      variant: "secondary",
      icon: <RotateCcwIcon className="size-4" aria-hidden="true" />,
      onSelect: onOpenRedo,
    });
  }

  const primary = actions.slice(0, 2);
  const overflow = actions.slice(2);

  return (
    <div className="flex flex-col gap-2">
      {phase === "done" && delegation.delivered ? (
        <span className="text-caption text-subtle-foreground">{text.handedBack}</span>
      ) : null}
      {primary.length === 0 ? null : (
        <div className="flex items-center gap-2" data-testid="delegation-mobile-actions">
          {primary.map((action) =>
            action.toSessionId !== undefined ? (
              <Button key={action.id} asChild size="md" variant={action.variant} className="h-11 min-w-0 flex-1">
                <Link to="/sessions/$sessionId" params={{ sessionId: action.toSessionId }}>
                  {action.icon}
                  <span className="truncate">{action.label}</span>
                </Link>
              </Button>
            ) : (
              <Button
                key={action.id}
                size="md"
                variant={action.variant}
                className="h-11 min-w-0 flex-1"
                loading={action.loading === true}
                onClick={action.onSelect}
              >
                {action.icon}
                <span className="truncate">{action.label}</span>
              </Button>
            ),
          )}
          {overflow.length === 0 ? null : (
            <AdaptiveMenu modal={false}>
              <AdaptiveMenuTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  aria-label={t.conversation.mobile.stream.more}
                  data-testid="delegation-more-actions"
                  className="size-11 shrink-0"
                >
                  <MoreHorizontalIcon className="size-5" aria-hidden="true" />
                </Button>
              </AdaptiveMenuTrigger>
              <AdaptiveMenuContent align="end" title={delegation.task}>
                {overflow.map((action) =>
                  action.toSessionId !== undefined ? (
                    <AdaptiveMenuItem key={action.id} asChild>
                      <Link to="/sessions/$sessionId" params={{ sessionId: action.toSessionId }}>
                        {action.icon}
                        {action.label}
                      </Link>
                    </AdaptiveMenuItem>
                  ) : (
                    <AdaptiveMenuItem key={action.id} {...(action.onSelect === undefined ? {} : { onSelect: action.onSelect })}>
                      {action.icon}
                      {action.label}
                    </AdaptiveMenuItem>
                  ),
                )}
              </AdaptiveMenuContent>
            </AdaptiveMenu>
          )}
        </div>
      )}
    </div>
  );
}

function PhaseBadge({ delegation, phase }: { delegation: DelegationDto; phase: DelegationPhase }) {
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
  const good = phase === "adopt" || phase === "takeover" || phase === "done";
  const bad = phase === "failed" || phase === "interrupted";
  const pendingVerdict = phase === "awaiting" || phase === "unverdicted";
  const spinning = phase === "running" || phase === "rework";
  const variant = good ? "success" : bad ? "danger" : pendingVerdict ? "warning" : spinning ? "primary" : "neutral";
  const Icon = good ? CheckIcon : phase === "queued" || pendingVerdict ? ClockIcon : bad ? TriangleAlertIcon : null;
  return (
    <Badge variant={variant} data-testid="delegation-status">
      {spinning ? <Spinner size="sm" /> : Icon === null ? null : <Icon aria-hidden="true" />}
      {label}
    </Badge>
  );
}

/** 步骤条：派工 → 执行 → 核实 → 验收（→ 合回）。同目录的委派没有「合回」这一步；丢弃的不合回。 */
function Steps({ phase, merge }: { phase: DelegationPhase; merge: "merged" | "conflict" | "manual" | "reverted" | "pending" | null }) {
  const text = useT().acceptance.card.steps;
  const decided = phase === "adopt" || phase === "takeover" || phase === "discard";
  const withMerge = merge !== null && phase !== "discard";
  const current = decided ? (withMerge && merge === "merged" ? 5 : 4) : phase === "awaiting" || phase === "unverdicted" || phase === "done" ? 3 : 1;
  const stopped = phase === "failed" || phase === "cancelled" || phase === "interrupted";
  const steps = [text.brief, text.run, text.check, text.verdict, ...(withMerge ? [text.merge] : [])];
  return (
    <ol className="m-0 flex list-none flex-wrap items-center gap-x-1 gap-y-1 p-0 text-caption" data-testid="delegation-steps">
      {steps.map((label, index) => {
        const done = index < current;
        const now = index === current && !stopped;
        return (
          <li key={label} className="inline-flex items-center gap-1">
            {index === 0 ? null : <span className={cn("h-px w-4", done ? "bg-success" : "bg-border-strong")} aria-hidden="true" />}
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5",
                done ? "text-success" : now ? "bg-primary-soft font-medium text-primary-text" : stopped && index === current ? "bg-danger-soft text-danger" : "text-subtle-foreground",
              )}
              {...(now ? { "aria-current": "step" as const } : {})}
            >
              {done ? <CheckIcon className="size-3" aria-hidden="true" /> : null}
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Section({ title, tag, fact = false, children, ...rest }: { title: string; tag?: string; fact?: boolean; children: ReactNode } & Omit<ComponentProps<"div">, "title" | "children">) {
  return (
    <div className="flex flex-col gap-1.5" {...rest}>
      <div className="flex items-center gap-2">
        <span className="text-caption font-medium text-foreground">{title}</span>
        {tag === undefined ? null : <Badge variant={fact ? "primary" : "outline"}>{tag}</Badge>}
      </div>
      {children}
    </div>
  );
}

function Brief({ delegation }: { delegation: DelegationDto }) {
  const t = useT();
  const text = t.acceptance.card;
  const brief = delegation.brief ?? null;
  const notice = delegation.notice ?? [];
  if (brief === null && notice.length === 0) return null;
  const rows: Array<{ label: string; items: readonly string[]; mono: boolean; numbered: boolean }> =
    brief === null
      ? []
      : [
          { label: text.row.scope, items: brief.scope, mono: true, numbered: false },
          { label: text.row.notDo, items: brief.notDo, mono: false, numbered: false },
          { label: text.row.acceptance, items: brief.acceptance, mono: false, numbered: true },
          { label: text.row.verify, items: brief.verify, mono: true, numbered: false },
          { label: text.row.references, items: brief.references, mono: true, numbered: false },
        ];
  return (
    <Section title={text.briefHeading} data-testid="delegation-brief">
      {brief === null ? null : (
        <dl className="m-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-small">
          <dt className="text-subtle-foreground">{text.row.taskType}</dt>
          <dd className="m-0">{t.acceptance.taskType[brief.taskType]}</dd>
          {rows.map((row) =>
            row.items.length === 0 ? null : (
              <div key={row.label} className="contents">
                <dt className="text-subtle-foreground">{row.label}</dt>
                <dd className="m-0 flex flex-col">
                  {row.items.map((item, index) => (
                    <span key={index} className={cn("break-words", row.mono && "font-mono text-caption")}>
                      {row.numbered ? `${index + 1}. ${item}` : item}
                    </span>
                  ))}
                </dd>
              </div>
            ),
          )}
        </dl>
      )}
      {notice.length === 0 ? null : (
        <details className="text-caption text-muted-foreground">
          <summary className="cursor-pointer">{text.row.notice(notice.length)}</summary>
          <ul className="m-0 mt-1 flex list-disc flex-col gap-0.5 pl-5">
            {notice.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </details>
      )}
    </Section>
  );
}

function Facts({ facts, git }: { facts: DelegationFactsDto; git: boolean }) {
  const text = useT().acceptance.card;
  const outside = facts.files.filter((file) => file.outOfScope).map((file) => file.path);
  const dependency = facts.files.filter((file) => file.dependency).map((file) => file.path);
  return (
    <Section title={text.factsHeading} tag={text.factsTag} fact data-testid="delegation-facts">
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        <Fact tone="neutral">{facts.files.length === 0 ? text.facts.noFiles : `${text.facts.files(facts.files.length)} +${facts.additions} −${facts.deletions}`}</Fact>
        {!facts.scopeChecked ? (
          <Fact tone="muted">{text.facts.scopeUnchecked}</Fact>
        ) : outside.length === 0 ? (
          <Fact tone="good">{text.facts.inScope}</Fact>
        ) : (
          <Fact tone="warn" detail={outside}>
            {text.facts.outOfScope(outside.length)}
          </Fact>
        )}
        {facts.newFiles > 0 ? <Fact tone="neutral">{text.facts.newFiles(facts.newFiles)}</Fact> : null}
        {dependency.length > 0 ? (
          <Fact tone="warn" detail={dependency}>
            {text.facts.dependency}
          </Fact>
        ) : null}
        {facts.commands.length === 0 ? <Fact tone="muted">{text.facts.noCommands}</Fact> : null}
        {facts.commands.map((command) => (
          <Fact key={command.command} tone={command.result === "passed" ? "good" : command.result === "failed" ? "bad" : command.result === "unclear" ? "warn" : "muted"}>
            <span className="font-mono text-caption">{command.command}</span>
            {" · "}
            {command.result === "passed"
              ? text.facts.commandPassed
              : command.result === "failed"
                ? text.facts.commandFailed(command.exitCode)
                : command.result === "unclear"
                  ? text.facts.commandUnclear
                  : text.facts.commandNotSeen}
          </Fact>
        ))}
        {facts.mismatches.map((line) => (
          <Fact key={line} tone="bad">
            {text.facts.mismatch} · {line}
          </Fact>
        ))}
      </ul>
      <p className="m-0 text-caption text-subtle-foreground">{git ? text.factsNoteGit : text.factsNote}</p>
    </Section>
  );
}

function Fact({ tone, detail, children }: { tone: "good" | "warn" | "bad" | "neutral" | "muted"; detail?: readonly string[]; children: ReactNode }) {
  return (
    <li className={cn("flex flex-col", tone === "warn" ? "text-warning" : tone === "bad" ? "text-danger" : tone === "good" ? "text-success" : tone === "muted" ? "text-subtle-foreground" : "text-foreground")}>
      <span className="break-words">{children}</span>
      {detail === undefined ? null : (
        <span className="break-all font-mono text-caption">
          {detail.slice(0, 8).join("  ")}
          {detail.length > 8 ? " …" : ""}
        </span>
      )}
    </li>
  );
}

function Submission({ delegation }: { delegation: DelegationDto }) {
  const t = useT();
  const text = t.acceptance.card;
  const submission = delegation.submission ?? null;
  const acceptance = delegation.brief?.acceptance ?? [];
  const answer = delegation.result?.finalMessage ?? null;
  const answered = new Set(submission?.criteria.map((item) => item.index) ?? []);
  const lists: Array<{ label: string; items: readonly string[] }> =
    submission === null
      ? []
      : [
          { label: text.notDone, items: submission.notDone },
          { label: text.deviations, items: submission.deviations },
          { label: text.assumptions, items: submission.assumptions },
        ];
  return (
    <Section title={text.submissionHeading} tag={text.submissionTag} data-testid="delegation-result">
      {submission === null ? (
        isLegacyDelegation(delegation) ? null : <p className="m-0 text-caption text-subtle-foreground">{text.noSubmission}</p>
      ) : (
        <div className="flex flex-col gap-1">
          {submission.summary === "" ? null : <p className="m-0 break-words">{submission.summary}</p>}
          {submission.criteria.length === 0 && acceptance.length === 0 ? null : (
            <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
              {submission.criteria.map((item) => (
                <li key={item.index} className="break-words">
                  <span className={cn("font-medium", item.status === "done" ? "text-success" : item.status === "partial" ? "text-warning" : "text-danger")}>
                    {item.index}. {text.criterion[item.status]}
                  </span>{" "}
                  {acceptance[item.index - 1] ?? ""}
                  {item.evidence === "" ? null : <span className="text-subtle-foreground"> · {item.evidence}</span>}
                </li>
              ))}
              {acceptance.map((item, index) =>
                answered.has(index + 1) ? null : (
                  <li key={`missing-${String(index)}`} className="break-words text-subtle-foreground">
                    {index + 1}. {text.unanswered} {item}
                  </li>
                ),
              )}
            </ol>
          )}
          {lists.map((list) =>
            list.items.length === 0 ? null : (
              <div key={list.label} className="flex flex-col">
                <span className="text-caption text-subtle-foreground">{list.label}</span>
                {list.items.map((item, index) => (
                  <span key={index} className="break-words">
                    {item}
                  </span>
                ))}
              </div>
            ),
          )}
        </div>
      )}
      {delegation.facts == null && delegation.result !== null && delegation.result.changedFiles.length > 0 ? (
        <span className="text-caption text-muted-foreground" title={delegation.result.changedFiles.map((file) => file.path).join("\n")}>
          {t.collab.delegation.changedFiles(delegation.result.changedFiles.length, delegation.result.additions, delegation.result.deletions)}
        </span>
      ) : null}
      {answer === null ? null : (
        <details className="text-small" {...(submission === null ? { open: true } : {})}>
          <summary className="cursor-pointer text-caption text-muted-foreground">{t.collab.delegation.finalMessage}</summary>
          <div className="mt-1 max-h-48 overflow-y-auto rounded-sm bg-muted px-2.5 py-1.5 text-foreground">
            <Markdown text={answer} />
          </div>
        </details>
      )}
    </Section>
  );
}

function Verdict({ delegation, issues }: { delegation: DelegationDto; issues: readonly DelegationIssueDto[] }) {
  const t = useT();
  const text = t.acceptance.card;
  const verdict = delegation.verdict ?? null;
  return (
    <Section title={text.verdictHeading} data-testid="delegation-verdict">
      {verdict === null ? null : (
        <p className="m-0 flex flex-wrap items-center gap-2">
          <Badge variant={verdict === "discard" ? "neutral" : verdict === "rework" ? "primary" : "success"}>{t.acceptance.verdict[verdict]}</Badge>
          <span className="text-caption text-subtle-foreground">{delegation.verdictBy === "user" ? text.by.user : text.by.agent}</span>
          {delegation.verdictNote ? <span className="break-words text-muted-foreground">{delegation.verdictNote}</span> : null}
        </p>
      )}
      {issues.length === 0 ? null : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={text.issues(issues.length)}>
          {issues.map((issue) => (
            <li key={issue.id} className={cn("flex flex-wrap items-baseline gap-x-2 gap-y-0.5", issue.addressed && "opacity-70")}>
              <Badge variant={issue.category === "brief_unclear" ? "neutral" : "warning"}>{t.acceptance.category[issue.category]}</Badge>
              {issue.file === null ? null : (
                <span className="font-mono text-caption text-muted-foreground">
                  {issue.file}
                  {issue.line === null ? "" : `:${issue.line}`}
                </span>
              )}
              <span className="min-w-0 break-words">{issue.problem}</span>
              {issue.addressed ? (
                <span className="text-caption text-subtle-foreground">{text.issuePhase.addressed}</span>
              ) : issue.phase === "verdict" ? null : (
                <span className="text-caption text-subtle-foreground">{text.issuePhase[issue.phase]}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** 排队中的消息（多 Agent 协作 S8）：轮到前一直显示、可以取消；开起来或没发出后不再显示（流里另有说明）。 */
export function QueuedRow({ itemId }: { itemId: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return (
    <p className="m-0 flex items-start gap-2 rounded-md bg-muted px-3 py-2 text-small text-muted-foreground" data-testid="stream-queued" role="status">
      <ClockIcon className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">{t.collab.queue.queued}</span>
      {itemId === "" ? null : (
        <Button
          size="sm"
          variant="ghost"
          loading={busy}
          data-testid="queued-cancel"
          onClick={() => {
            setBusy(true);
            void api
              .cancelSchedulerItem(itemId)
              .catch((cause: unknown) => reportFailure(cause, { surface: "action", title: t.collab.queue.cancelFailed }))
              .finally(() => setBusy(false));
          }}
        >
          {t.collab.queue.cancel}
        </Button>
      )}
    </p>
  );
}
