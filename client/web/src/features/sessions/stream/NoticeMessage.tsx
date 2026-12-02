import type { DelegationDto, MessageNoticeDto, ReviewDto } from "@suduo/client-contracts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardCheckIcon,
  ClipboardListIcon,
  CornerDownLeftIcon,
  ScanSearchIcon,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { ConversationMessage } from "../../../event-projection/reducer.js";
import type { Messages } from "../../../i18n/messages/index.js";
import { useT } from "../../../i18n/provider.js";
import { formatClock } from "../../../ui/format.js";
import { Markdown } from "../../../ui/markdown.js";
import { factsNeedAttention } from "./delegation-phase.js";
import type { TurnViewActions } from "./TurnView.js";
import { UserBubble } from "./UserBubble.js";

/**
 * SuDuo 代发消息的展示（需求「代发消息的展示」R3 / R4 / R5）：
 * - delegation_result / verdict_reminder / review_result：一行事件，点击定位对应卡片并短暂高亮，卡片不在当前时间线时就地展开原文；
 * - delegation_message (first=true) / review_brief：默认收起的「派工单」/「评审说明」卡片，点开看全文 Markdown；
 * - review_apply / rules_apply / delegation_message 后续消息：走 UserBubble（超过 6 行折叠，后续消息带「来自 <发起方>」）。
 */

export interface NoticeCardTarget {
  kind: "delegation" | "review";
  id: string;
}

export interface NoticeStreamContext {
  delegations: ReadonlyMap<string, DelegationDto>;
  reviews: ReadonlyMap<string, ReviewDto>;
  /** 当前会话的主理 Agent 名（verdict_reminder 用）。 */
  leadAgentName?: string | null;
  /** 委派子会话的发起方 Agent 名（delegation_message 后续消息用）。 */
  delegatedFromAgent?: string | null;
  /** 定位并高亮时间线里的委派卡片或评审卡片；返回 false 时由调用方改就地展开原文。 */
  onJumpToCard?(target: NoticeCardTarget): boolean;
}

export const COLLAPSE_AFTER_LINES = 6;

export function countLines(text: string): number {
  return text === "" ? 0 : text.split(/\r?\n/).length;
}

export function isSystemEventNotice(notice: MessageNoticeDto | undefined): boolean {
  return (
    notice !== undefined &&
    (notice.kind === "delegation_result" || notice.kind === "verdict_reminder" || notice.kind === "review_result")
  );
}

export function isBriefCardNotice(notice: MessageNoticeDto | undefined): boolean {
  return (
    notice !== undefined &&
    ((notice.kind === "delegation_message" && notice.first === true) || notice.kind === "review_brief")
  );
}

/** 从派工单正文里认出任务类型和验收标准条数；认不出的不显示（R5）。 */
export function parseBriefMeta(text: string): { taskType: string | null; criteriaCount: number } {
  const typeMatch = /^(?:任务类型[：:]|Task type\s*:)\s*(.+)$/im.exec(text);
  const taskType = typeMatch?.[1]?.trim() || null;

  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /^(?:#{1,4}\s*)?(?:验收标准|Acceptance criteria\b)/i.test(line.trim()));
  let criteriaCount = 0;
  if (headerIndex !== -1) {
    let index = headerIndex + 1;
    // 允许标题与首条之间有一个空行。
    if (index < lines.length && lines[index]!.trim() === "") index += 1;
    while (index < lines.length) {
      const line = lines[index]!;
      if (/^\s*\d+\.\s+\S/.test(line)) {
        criteriaCount += 1;
        index += 1;
        continue;
      }
      // 允许单条验收标准折行缩进。
      if (criteriaCount > 0 && /^\s{2,}\S/.test(line)) {
        index += 1;
        continue;
      }
      break;
    }
  }
  return { taskType, criteriaCount };
}

/** 按消息上的 notice 分派：系统事件行 / 派工单或评审说明卡片 / 普通或可折叠用户气泡。 */
export function StreamUserEntry({
  message,
  inline = false,
  actions,
  noticeContext,
  roundIndex,
}: {
  message: ConversationMessage;
  inline?: boolean;
  actions?: TurnViewActions | undefined;
  noticeContext?: NoticeStreamContext | undefined;
  roundIndex?: number | undefined;
}) {
  // 讨论里真人发进共享会话的消息（带 source）：走 UserBubble，按 byOwner 区分样式，不按系统代发通知折叠。
  if (message.source !== undefined) {
    return (
      <UserBubble
        message={message}
        inline={inline}
        {...(actions === undefined ? {} : { actions })}
        {...(roundIndex === undefined ? {} : { roundIndex })}
        delegatedFromAgent={noticeContext?.delegatedFromAgent ?? null}
      />
    );
  }
  const notice = message.notice;
  if (isSystemEventNotice(notice)) {
    return (
      <SystemEventRow
        message={message}
        notice={notice!}
        {...(noticeContext === undefined ? {} : { context: noticeContext })}
      />
    );
  }
  if (isBriefCardNotice(notice)) {
    return <BriefMessageCard message={message} notice={notice!} />;
  }
  return (
    <UserBubble
      message={message}
      inline={inline}
      {...(actions === undefined ? {} : { actions })}
      {...(roundIndex === undefined ? {} : { roundIndex })}
      delegatedFromAgent={noticeContext?.delegatedFromAgent ?? null}
    />
  );
}

/** R3：系统自动发的消息（delegation_result / verdict_reminder / review_result）显示成一行事件。 */
export function SystemEventRow({
  message,
  notice,
  context,
}: {
  message: ConversationMessage;
  notice: MessageNoticeDto;
  context?: NoticeStreamContext;
}) {
  const t = useT();
  const nt = t.conversation.notice;
  const [expanded, setExpanded] = useState(false);

  const delegation = notice.delegationId === undefined ? undefined : context?.delegations.get(notice.delegationId);
  const review = notice.reviewId === undefined ? undefined : context?.reviews.get(notice.reviewId);

  const target: NoticeCardTarget | null =
    notice.kind === "review_result"
      ? notice.reviewId !== undefined && review !== undefined
        ? { kind: "review", id: notice.reviewId }
        : null
      : notice.delegationId !== undefined && delegation !== undefined
        ? { kind: "delegation", id: notice.delegationId }
        : null;

  const canJump = target !== null && context?.onJumpToCard !== undefined;

  const Icon =
    notice.kind === "delegation_result"
      ? CornerDownLeftIcon
      : notice.kind === "verdict_reminder"
        ? ClipboardCheckIcon
        : ScanSearchIcon;

  const titleHint = canJump
    ? target.kind === "review"
      ? nt.jumpToReview
      : nt.jumpToDelegation
    : expanded
      ? nt.collapseRaw
      : nt.expandRaw;

  const handleClick = () => {
    if (canJump && context?.onJumpToCard?.(target) === true) {
      return;
    }
    setExpanded((current) => !current);
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="system-notice-event" data-notice-kind={notice.kind}>
      <button
        type="button"
        className="flex min-h-8 w-full items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-left text-small text-muted-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        title={titleHint}
        aria-expanded={canJump ? undefined : expanded}
        data-testid="system-notice-trigger"
        onClick={handleClick}
      >
        <Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <SystemEventSummary notice={notice} delegation={delegation} review={review} leadAgentName={context?.leadAgentName ?? null} />
        <span className="shrink-0 text-caption text-subtle-foreground">{formatClock(message.ts)}</span>
        {canJump ? null : expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        )}
      </button>
      {expanded ? (
        <div className="rounded-md border border-border bg-card px-3 py-2.5 text-small text-foreground" data-testid="system-notice-body">
          <Markdown text={message.text} />
        </div>
      ) : null}
    </div>
  );
}

function SystemEventSummary({
  notice,
  delegation,
  review,
  leadAgentName,
}: {
  notice: MessageNoticeDto;
  delegation: DelegationDto | undefined;
  review: ReviewDto | undefined;
  leadAgentName: string | null;
}) {
  const t = useT();
  const nt = t.conversation.notice;

  if (notice.kind === "delegation_result") {
    if (delegation === undefined) {
      return <span className="min-w-0 flex-1 truncate text-foreground">{notice.label ?? nt.delegationResultFallback}</span>;
    }
    const headline = nt.delegationResult(delegation.agentName, delegation.task);
    const fileStat = delegationFileStat(delegation);
    const verifyText = delegationVerifySummary(delegation, t);
    const warn = factsNeedAttention(delegation.facts);
    // 窄的时候先截任务标题，改动量与核实结论保住（真机验证问题 1）。
    return (
      <span className="flex min-w-0 flex-1 items-baseline">
        <span className="min-w-0 truncate text-foreground">{headline}</span>
        <span className="shrink-0 whitespace-nowrap">
        {fileStat === null ? null : (
          <>
            <span className="text-subtle-foreground"> · </span>
            <span>{t.acceptance.card.facts.files(fileStat.files)} </span>
            <span className="font-mono text-diff-add-fg">+{fileStat.additions}</span>{" "}
            <span className="font-mono text-diff-del-fg">−{fileStat.deletions}</span>
          </>
        )}
        {verifyText === null ? null : (
          <>
            <span className="text-subtle-foreground"> · </span>
            <span className={cn(warn && "text-warning")}>{verifyText}</span>
          </>
        )}
        </span>
      </span>
    );
  }

  if (notice.kind === "verdict_reminder") {
    const lead = leadAgentName || nt.leadFallback;
    const task = delegation?.task ?? notice.label ?? null;
    return (
      <span className="min-w-0 flex-1 truncate text-foreground">
        {task === null ? nt.verdictReminderNoTask(lead) : nt.verdictReminder(lead, task)}
      </span>
    );
  }

  // review_result
  if (review === undefined) {
    return <span className="min-w-0 flex-1 truncate text-foreground">{notice.label ?? nt.reviewResultFallback}</span>;
  }
  const summary =
    review.status === "submitted" || review.findings.length > 0
      ? nt.reviewResult(review.agentName, review.findings.length)
      : nt.reviewResultStatus(review.agentName, t.collab.review.status[review.status] ?? review.status);
  return <span className="min-w-0 flex-1 truncate text-foreground">{summary}</span>;
}

function delegationFileStat(delegation: DelegationDto): { files: number; additions: number; deletions: number } | null {
  const facts = delegation.facts ?? null;
  if (facts !== null && facts.files.length > 0) {
    return { files: facts.files.length, additions: facts.additions, deletions: facts.deletions };
  }
  const result = delegation.result ?? null;
  if (result !== null && result.changedFiles.length > 0) {
    return { files: result.changedFiles.length, additions: result.additions, deletions: result.deletions };
  }
  return null;
}

function delegationVerifySummary(delegation: DelegationDto, t: Messages): string | null {
  const nt = t.conversation.notice;
  const facts = delegation.facts ?? null;
  if (facts !== null) {
    if (factsNeedAttention(facts)) {
      const flags: string[] = [];
      if (facts.outOfScope > 0) flags.push(t.acceptance.card.facts.outOfScope(facts.outOfScope));
      if (facts.dependencyChanged) flags.push(t.acceptance.card.facts.dependency);
      if (facts.commands.some((command) => command.result === "failed")) flags.push(t.acceptance.profile.factsFlags.commandFailed);
      if (facts.commands.some((command) => command.result === "unclear")) flags.push(nt.verifyUnclear);
      if (facts.mismatches.length > 0) flags.push(t.acceptance.card.facts.mismatch);
      return flags.length > 0 ? flags.join(nt.verifyJoin) : t.acceptance.card.attention;
    }
    if (facts.commands.some((command) => command.result === "not_seen")) {
      return nt.verifyNotSeen;
    }
    return nt.verifyPassed;
  }
  if (delegation.status !== "completed") {
    return t.collab.delegation.status[delegation.status];
  }
  return null;
}

/** R5：子会话里的「派工单」卡片与评审会话里的「评审说明」卡片（默认收起，样式照 DelegationCard 收起态）。 */
export function BriefMessageCard({
  message,
  notice,
}: {
  message: ConversationMessage;
  notice: MessageNoticeDto;
}) {
  const t = useT();
  const nt = t.conversation.notice;
  const [open, setOpen] = useState(false);

  const isReview = notice.kind === "review_brief";
  const title = isReview ? nt.reviewBriefTitle : nt.briefTitle;
  const Icon = isReview ? ScanSearchIcon : ClipboardListIcon;
  const label = notice.label ?? firstNonEmptyLine(message.text);
  const meta = isReview ? null : parseBriefMeta(message.text);

  return (
    <section className="rounded-md border border-border bg-card" data-testid="brief-card" data-notice-kind={notice.kind}>
      <header className="flex min-h-9 flex-wrap items-center gap-2 px-3 py-1.5 text-small">
        <button
          type="button"
          className="inline-flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={open}
          data-testid="brief-card-toggle"
          onClick={() => setOpen((current) => !current)}
        >
          {open ? (
            <ChevronDownIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          )}
          <Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <span className="shrink-0 font-medium text-foreground">{title}</span>
          {label === null ? null : (
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={label}>
              {label}
            </span>
          )}
        </button>
        {meta?.taskType ? (
          <Badge variant="neutral" data-testid="brief-card-task-type">
            {meta.taskType}
          </Badge>
        ) : null}
        {meta !== null && meta.criteriaCount > 0 ? (
          <span className="shrink-0 text-caption text-subtle-foreground" data-testid="brief-card-criteria">
            {nt.criteriaCount(meta.criteriaCount)}
          </span>
        ) : null}
        <span className="shrink-0 text-caption text-subtle-foreground">{formatClock(message.ts)}</span>
      </header>
      {open ? (
        <div className="border-t border-border px-3 py-2.5 text-small text-foreground" data-testid="brief-card-body">
          <Markdown text={message.text} />
        </div>
      ) : null}
    </section>
  );
}

export function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}
