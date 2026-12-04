import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  formatExternalItemNumber,
  type AgentRunSummaryDto,
  type ChangeProposalDecisionDto,
  type ChangeProposalDto,
  type ChangeProposalFieldDto,
  type RoomDto,
} from "@suduo/cloud-contracts";
import { CheckIcon, ChevronRightIcon, CopyIcon, ExternalLinkIcon, FilePenLineIcon, InfoIcon, LogInIcon, SettingsIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { classifyFailure } from "../../../feedback/classify.js";
import { ConfirmDialog } from "../../../feedback/components/index.js";
import type { Messages } from "../../../i18n/messages/index.js";
import { useT } from "../../../i18n/provider.js";
import { formatClock, formatDateTime } from "../../../ui/format.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { showMessage } from "../../../ui/message.js";
import { useLarkConnection } from "../../lark/connection.js";
import { larkGateState, type LarkGateState } from "../../lark/LarkGate.js";
import { LarkLoginDialog, type LarkLoginMode } from "../../lark/LarkLoginDialog.js";
import { LarkChangeTable } from "../../sessions/ApprovalDock.js";
import { proposalPreviewQuery, useApplyProposal, useDismissProposal, useReplyProposals, useRunProposals } from "../proposals.js";
import { PhoneCardMoreMenu } from "./PhoneCardActions.js";

/**
 * 讨论里的改动提案卡（需求看板接入 Lark X6；需求 4.8、11.2「改动提案卡（我来确认）」、11.3 线框；技术设计 4.4、K7、K21；ADR-0022）：
 * 「改动提案 · 状态」、改哪一行哪个字段（追加 / 替换 / 新建行 / 删除行）、要写的内容（追加带「+」）、未校验标记；
 * 「看 Lark 当前内容」以你本人的 Lark 身份读；待确认时「不用了」+「确认写入」（删除用危险样式并二次确认），
 * 已写入写明谁、何时、以哪个 Lark 账号，不用了之后可以「仍然写入」，失败时给原因、「重试」与「复制内容」。
 * 你的 Lark 没设置 / 没登录 / 要重新登录时，写入按钮换成「设置 Lark 后写入」「登录 Lark 后写入」「重新登录后写入」，就地登录后接着写。
 * 每张卡只有一个主要按钮。一致性（ADR-0004 / K7）：不按状态拦任何操作，只显示由决定记录推出的状态。
 */
export function ChangeProposalCard({ proposal, room }: { proposal: ChangeProposalDto; room: RoomDto }) {
  const t = useT();
  const text = t.rooms.proposal;
  const phone = useLayoutTier() === "phone";
  const connection = useLarkConnection().data;
  const gate = larkGateState(connection, "write");
  const apply = useApplyProposal();
  const dismiss = useDismissProposal();
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [loginMode, setLoginMode] = useState<LarkLoginMode | null>(null);
  const deleting = proposal.operation === "delete";
  const applying = apply.isPending && apply.variables?.id === proposal.id;
  const dismissing = dismiss.isPending && dismiss.variables?.id === proposal.id;
  const item = room.externalItem ?? null;
  const ownRow = item !== null && proposal.recordId !== null && proposal.recordId === item.recordId;
  const otherRow = proposal.recordId !== null && !ownRow;
  // 删除、改别的行：卡上要能认出是哪一行。提案里的标题是提的一方给的、没核对过，所以以你本人的身份读一次这一行的当前标题
  // （同「看 Lark 当前内容」那一次读取），显示它；读不到就写明（X6 复核 H1）。
  const live = useQuery({ ...proposalPreviewQuery(proposal.id), enabled: proposal.status !== "applied" && gate.kind === "ready" && (deleting || otherRow) });
  const liveTitle = live.data === undefined || live.data.preview.previewError !== undefined ? null : live.data.preview.record.title;
  const target = recordLabel(proposal, room, text, liveTitle);
  const appliedDecision = proposal.decisions.find((decision) => decision.decision === "applied") ?? null;
  const latest = proposal.decisions.at(-1) ?? null;
  const dismissedAfter =
    appliedDecision === null ? null : (proposal.decisions.slice(proposal.decisions.indexOf(appliedDecision) + 1).find((decision) => decision.decision === "dismissed") ?? null);

  // 确认写入：删除先二次确认；其余直接以你本人的身份执行。
  const start = () => {
    if (deleting) setConfirmDelete(true);
    else apply.mutate(proposal);
  };
  const copy = () => {
    void navigator.clipboard
      .writeText(copyText(proposal, target, text))
      .then(() => showMessage(text.copied, "success"))
      .catch(() => showMessage(text.copyFailed, "warning"));
  };

  const writeLabel = deleting ? text.applyDelete : proposal.status === "dismissed" ? text.applyAnyway : proposal.status === "failed" ? text.retry : text.apply;
  // 每张卡只有一个主要按钮：待确认的「确认写入」、失败的「重试」；不用了之后的「仍然写入」是次要的。删除用危险样式。
  const writeVariant = proposal.status === "dismissed" ? "secondary" : deleting ? "danger" : "primary";
  const phoneBtnClass = phone ? "min-h-11 flex-1" : undefined;
  const writeButton = (() => {
    switch (gate.kind) {
      case "ready":
        return (
          <Button size="sm" variant={writeVariant} className={phoneBtnClass} loading={applying} disabled={dismissing} data-testid="proposal-apply" onClick={start}>
            {applying ? null : deleting ? <Trash2Icon /> : <CheckIcon />}
            {applying ? text.applying : writeLabel}
          </Button>
        );
      case "loading":
        return (
          <Button size="sm" variant={writeVariant} className={phoneBtnClass} loading data-testid="proposal-apply">
            {writeLabel}
          </Button>
        );
      case "setup":
      case "app_error":
        return (
          <Button size="sm" variant={writeVariant} className={phoneBtnClass} asChild data-testid="proposal-gate" data-gate={gate.kind}>
            <Link to="/settings/$section" params={{ section: "lark" }}>
              <SettingsIcon />
              {text.setup}
            </Link>
          </Button>
        );
      case "login":
      case "relogin":
        return (
          <Button size="sm" variant={writeVariant} className={phoneBtnClass} data-testid="proposal-gate" data-gate={gate.kind} onClick={() => setLoginMode(gate.kind === "login" ? "login" : "relogin")}>
            <LogInIcon />
            {gate.kind === "login" ? text.signIn : text.relogin}
          </Button>
        );
    }
  })();

  const statusTone = proposal.status === "applied" ? "success" : proposal.status === "failed" ? "danger" : proposal.status === "pending" ? "primary" : "neutral";
  const Icon = deleting ? Trash2Icon : FilePenLineIcon;
  return (
    <section
      className={cn(
        "mt-1.5 flex max-w-[640px] flex-col rounded-md border bg-card text-small",
        deleting && proposal.status === "pending" ? "border-danger/40" : "border-border",
        phone && "mt-0 max-w-none border-l-[3px]",
        phone && (deleting ? "border-l-danger" : "border-l-primary"),
      )}
      aria-label={text.cardLabel(text.status[proposal.status])}
      data-testid="change-proposal-card"
      data-proposal-id={proposal.id}
      data-status={proposal.status}
      data-operation={proposal.operation}
      data-validated={String(proposal.validated)}
    >
      <header className="flex min-h-9 flex-wrap items-center gap-2 px-3 py-1.5">
        <Icon className={cn("size-3.5 shrink-0", deleting ? "text-danger" : "text-subtle-foreground")} aria-hidden="true" />
        <span className="font-medium text-foreground">{text.title}</span>
        <Badge variant={statusTone} data-testid="proposal-status">
          {proposal.status === "applied" ? <CheckIcon aria-hidden="true" /> : null}
          {text.status[proposal.status]}
        </Badge>
        {proposal.validated ? null : (
          <Badge variant="warning" title={text.unvalidatedHint} data-testid="proposal-unvalidated">
            <TriangleAlertIcon aria-hidden="true" />
            {text.unvalidated}
          </Badge>
        )}
      </header>
      <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
        <ProposalContent proposal={proposal} target={target} />
        {otherRow ? (
          <p className="m-0 flex items-start gap-1.5 text-caption text-warning" role="note" data-testid="proposal-other-row">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            {liveTitle === null ? text.otherRow : text.otherRowNamed(liveTitle === "" ? text.untitled : liveTitle)}
          </p>
        ) : null}
        {proposal.validated ? null : <p className="m-0 text-caption text-subtle-foreground">{text.unvalidatedHint}</p>}
        {proposal.status === "applied" ? null : (
          <ProposalPreview proposal={proposal} expanded={expanded} onToggle={() => setExpanded((open) => !open)} gate={gate.kind} />
        )}
        <ProposalOutcome proposal={proposal} applied={appliedDecision} latest={latest} dismissedAfter={dismissedAfter} />
        <div className={cn("flex flex-wrap items-center justify-end gap-2", phone && "pt-1")} data-testid="proposal-actions">
          {proposal.status === "pending" && gate.kind === "ready" ? (
            <span className={cn("text-caption text-subtle-foreground", phone ? "basis-full" : "mr-auto")}>{text.asYou}</span>
          ) : null}
          {proposal.status === "applied" ? (
            ownRow && item !== null ? (
              <Button size="sm" variant="ghost" className={phoneBtnClass} asChild data-testid="proposal-open-in-lark">
                <a href={item.url} target="_blank" rel="noreferrer noopener">
                  <ExternalLinkIcon />
                  {text.openInLark}
                </a>
              </Button>
            ) : null
          ) : phone ? (
            <>
              {proposal.status === "pending" || proposal.status === "failed" ? (
                <Button size="sm" variant="secondary" className="min-h-11 flex-1" loading={dismissing} disabled={applying} data-testid="proposal-dismiss" onClick={() => dismiss.mutate(proposal)}>
                  {text.dismiss}
                </Button>
              ) : null}
              {writeButton}
              {proposal.status === "failed" ? (
                <PhoneCardMoreMenu
                  title={text.title}
                  actions={[
                    {
                      id: "copy",
                      label: text.copy,
                      icon: <CopyIcon className="size-4" aria-hidden="true" />,
                      onSelect: copy,
                    },
                  ]}
                />
              ) : null}
            </>
          ) : (
            <>
              {proposal.status === "pending" || proposal.status === "failed" ? (
                <Button size="sm" variant="secondary" loading={dismissing} disabled={applying} data-testid="proposal-dismiss" onClick={() => dismiss.mutate(proposal)}>
                  {text.dismiss}
                </Button>
              ) : null}
              {proposal.status === "failed" ? (
                <Button size="sm" variant="secondary" data-testid="proposal-copy" onClick={copy}>
                  <CopyIcon />
                  {text.copy}
                </Button>
              ) : null}
              {writeButton}
            </>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={text.confirmDelete.title}
        description={
          liveTitle !== null
            ? text.confirmDelete.description(target)
            : live.isFetching
              ? text.confirmDelete.reading(target)
              : text.confirmDelete.unreadable(target)
        }
        confirmLabel={text.confirmDelete.confirm}
        onConfirm={() => apply.mutate(proposal)}
      />
      <LarkLoginDialog
        open={loginMode !== null}
        onOpenChange={(open) => {
          if (!open) setLoginMode(null);
        }}
        mode={loginMode ?? "login"}
        // 就地登录后接着写（删除仍先二次确认）。
        onSignedIn={start}
      />
    </section>
  );
}

/** 要改的内容：一个字段的改字段写成「标题（LK-12） · 字段 · 追加」+ 值；其余列出各字段。删除只写哪一行与提醒。 */
function ProposalContent({ proposal, target }: { proposal: ChangeProposalDto; target: string }) {
  const t = useT();
  const text = t.rooms.proposal;
  const single = proposal.operation === "update" && proposal.fields.length === 1 ? proposal.fields[0]! : null;
  const head =
    single !== null
      ? [target, single.name, text.mode[single.mode]]
      : [target, proposal.operation === "update" ? text.fieldsCount(proposal.fields.length) : text.operation[proposal.operation]];
  return (
    <>
      <p className="m-0 font-medium break-words text-foreground" data-testid="proposal-target">
        {head.join(" · ")}
      </p>
      {proposal.operation === "delete" ? (
        <p className="m-0 flex items-start gap-1.5 text-danger" role="note" data-testid="proposal-delete-note">
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {text.deleteNote}
        </p>
      ) : single !== null ? (
        <FieldValue mode={single.mode} value={proposalValueText(single)} />
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="proposal-fields">
          {proposal.fields.map((field) => (
            <li key={`${field.fieldId ?? ""}:${field.name}`} className="flex min-w-0 gap-2">
              <span className="w-1/4 shrink-0 truncate text-muted-foreground" title={field.name}>
                {field.name}
              </span>
              <FieldValue mode={field.mode} value={proposalValueText(field)} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function FieldValue({ mode, value }: { mode: "set" | "append"; value: string }) {
  const t = useT();
  const text = t.rooms.proposal;
  return (
    <span
      className={cn("min-w-0 flex-1 break-words whitespace-pre-wrap line-clamp-4", mode === "append" ? "text-diff-add-fg" : "text-foreground")}
      title={value}
      data-testid="proposal-value"
    >
      {mode === "append" ? `+ ${value}` : value === "" ? text.cleared : value}
    </span>
  );
}

/** 「看 Lark 当前内容」：展开时以你本人的身份读（未校验的提案这时核对），对不上的地方列出来，不挡确认。 */
function ProposalPreview({ proposal, expanded, onToggle, gate }: { proposal: ChangeProposalDto; expanded: boolean; onToggle(): void; gate: LarkGateState["kind"] }) {
  const t = useT();
  const text = t.rooms.proposal;
  const ready = gate === "ready";
  const preview = useQuery({ ...proposalPreviewQuery(proposal.id), enabled: expanded && ready });
  let body: ReactNode = null;
  if (expanded) {
    if (gate === "loading") body = <p className="m-0 text-caption text-subtle-foreground">{t.lark.gate.loading}</p>;
    else if (!ready) body = <p className="m-0 text-caption text-subtle-foreground">{text.previewSignIn}</p>;
    else if (preview.isPending)
      body = (
        <p className="m-0 flex items-center gap-1.5 text-caption text-subtle-foreground" role="status">
          <Spinner size="sm" />
          {text.previewLoading}
        </p>
      );
    else if (preview.isError) body = <p className="m-0 text-caption text-danger">{text.previewFailed(classifyFailure(preview.error).message)}</p>;
    else {
      const data = preview.data;
      body = (
        <div className="flex flex-col gap-1.5" data-testid="proposal-preview">
          {data.preview.identity === null ? null : <p className="m-0 text-caption text-subtle-foreground">{text.previewAs(data.preview.identity.name)}</p>}
          {proposal.operation === "delete" && data.preview.previewError === undefined ? (
            <p className="m-0 text-foreground" data-testid="proposal-preview-record">
              {text.currentRecord(data.preview.record.title === "" ? text.untitled : data.preview.record.title)}
            </p>
          ) : null}
          {data.problems.length === 0 ? null : (
            <div className="flex flex-col gap-0.5 rounded-sm bg-warning-soft px-2 py-1.5 text-caption text-foreground" role="note" data-testid="proposal-problems">
              <span className="font-medium">{text.problems}</span>
              {data.problems.map((problem) => (
                <span key={problem}>{problem}</span>
              ))}
            </div>
          )}
          {data.renamed.map((entry) => (
            <p key={entry.from} className="m-0 text-caption text-subtle-foreground">
              {text.renamed(entry.from, entry.to)}
            </p>
          ))}
          {data.preview.previewError === undefined ? null : (
            <p className="m-0 text-caption text-subtle-foreground">{data.preview.previewError === "timeout" ? text.previewTimeout : text.previewUnreadable}</p>
          )}
          {proposal.operation === "delete" ? null : <LarkChangeTable change={data.preview} creating={proposal.operation === "create"} />}
        </div>
      );
    }
  }
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        className="inline-flex items-center gap-1 self-start rounded-xs text-caption text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:px-1"
        aria-expanded={expanded}
        data-testid="proposal-preview-toggle"
        onClick={onToggle}
      >
        <ChevronRightIcon className={cn("size-3.5 transition-transform", expanded && "rotate-90")} aria-hidden="true" />
        {expanded ? text.hideCurrent : text.showCurrent}
      </button>
      {body}
    </div>
  );
}

/** 结果一行：已写入（谁、何时、以哪个 Lark 账号；之后有人点了不用了只告知）、不用了（谁、何时）、写入失败（原因、谁何时试的）。 */
function ProposalOutcome({
  proposal,
  applied,
  latest,
  dismissedAfter,
}: {
  proposal: ChangeProposalDto;
  applied: ChangeProposalDecisionDto | null;
  latest: ChangeProposalDecisionDto | null;
  dismissedAfter: ChangeProposalDecisionDto | null;
}) {
  const t = useT();
  const text = t.rooms.proposal;
  if (proposal.status === "applied" && applied !== null) {
    return (
      <div className="flex flex-col gap-0.5" data-testid="proposal-outcome">
        <p className="m-0 flex items-center gap-1.5 text-success" title={formatDateTime(applied.createdAt)}>
          <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{text.appliedBy(applied.decidedBy.displayName, formatClock(applied.createdAt), applied.larkUser?.name ?? null)}</span>
        </p>
        {dismissedAfter === null ? null : <p className="m-0 text-caption text-subtle-foreground" data-testid="proposal-dismissed-after">{text.dismissedAfter(dismissedAfter.decidedBy.displayName)}</p>}
      </div>
    );
  }
  if (latest === null) return null;
  if (proposal.status === "dismissed") {
    return (
      <p className="m-0 text-caption text-subtle-foreground" title={formatDateTime(latest.createdAt)} data-testid="proposal-outcome">
        {text.dismissedBy(latest.decidedBy.displayName, formatClock(latest.createdAt))}
      </p>
    );
  }
  if (proposal.status === "failed") {
    return (
      <div className="flex flex-col gap-0.5" data-testid="proposal-outcome">
        <p className="m-0 flex items-start gap-1.5 text-danger">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{text.failed(failureReason(latest, text))}</span>
        </p>
        <p className="m-0 text-caption text-subtle-foreground" title={formatDateTime(latest.createdAt)}>
          {text.failedBy(latest.decidedBy.displayName, formatClock(latest.createdAt))}
        </p>
      </div>
    );
  }
  return null;
}

type ProposalText = Messages["rooms"]["proposal"];

/**
 * 失败原因：认得的 code 按看的人的语言说（带字段名）；「其他」与认不出的用点按者写下的说明（X7 复核 L5：「其他」时说明里才有
 * Lark 给的原因，不能换成笼统的「Lark 没有写成功」）。
 */
function failureReason(decision: ChangeProposalDecisionDto, text: ProposalText): string {
  const code = decision.result?.code ?? null;
  const known = code !== null && code !== "other" && code in text.failure ? text.failure[code as keyof ProposalText["failure"]] : null;
  if (known === null) return decision.result?.message || text.failure.other;
  const field = decision.result?.field;
  return field === undefined || field === "" ? known : text.failureField(known, field);
}

/**
 * 卡上写的是哪一行：讨论所属的那一行用锚点的标题快照与 LK-n；别的行用以你本人身份读到的当前标题（还没读到时只写行 id——
 * 提案里的标题是提的一方给的，没核对过）；新建是新行的标题或「新的一行」。
 */
function recordLabel(proposal: ChangeProposalDto, room: RoomDto, text: ProposalText, liveTitle: string | null): string {
  const item = room.externalItem ?? null;
  if (proposal.recordId === null) return proposal.title === "" ? text.newRow : proposal.title;
  if (item !== null && proposal.recordId === item.recordId) {
    const title = liveTitle !== null && liveTitle !== "" ? liveTitle : item.title !== "" ? item.title : proposal.title !== "" ? proposal.title : text.untitled;
    return text.record(title, formatExternalItemNumber(item.source, item.number));
  }
  return liveTitle === null || liveTitle === "" ? text.recordId(proposal.recordId) : text.record(liveTitle, proposal.recordId);
}

/**
 * 要写的内容（给人看）：按真正会写进去的取值来显示（X6 复核 M1：不用提的一方另给的说明文字，免得卡上看到的与写进去的不一样）。
 * 追加是那段文字；其余字符串原样、数字与布尔转文字、数组用逗号连、超链接显示链接、清空为空串。
 */
export function proposalValueText(field: Pick<ChangeProposalFieldDto, "mode" | "value">): string {
  const value = field.value;
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
  if (typeof value === "object") {
    const link = (value as { link?: unknown }).link;
    if (typeof link === "string") return link;
  }
  return JSON.stringify(value);
}

/** 「复制内容」：哪一行、做什么，加上每个字段（失败时人去 Lark 手动处理用）。 */
function copyText(proposal: ChangeProposalDto, target: string, text: ProposalText): string {
  const lines = [`${target} · ${text.operation[proposal.operation]}`];
  for (const field of proposal.fields) lines.push(text.copyField(field.name, text.mode[field.mode], proposalValueText(field)));
  return lines.join("\n");
}

/** 挂在 Agent 回答下面的提案卡（外部讨论）。 */
export function ReplyProposals({ messageId }: { messageId: string }) {
  const { room, proposals } = useReplyProposals(messageId);
  if (room === null || proposals.length === 0) return null;
  return (
    <div className="flex flex-col" data-testid="reply-proposals">
      {proposals.map((proposal) => (
        <ChangeProposalCard key={proposal.id} proposal={proposal} room={room} />
      ))}
    </div>
  );
}

/** 回答出来之前，这次任务的提案卡挂在任务卡下面。 */
export function RunProposals({ run }: { run: AgentRunSummaryDto }) {
  const { room, proposals } = useRunProposals(run.id);
  if (room === null || proposals.length === 0 || run.replyMessageId !== null) return null;
  return (
    <div className="flex flex-col" data-testid="run-proposals">
      {proposals.map((proposal) => (
        <ChangeProposalCard key={proposal.id} proposal={proposal} room={room} />
      ))}
    </div>
  );
}

/** 主消息流的任务状态行旁：这次任务有几个改动提案（待确认的有几个），点开话题看。 */
export function RunProposalsChip({ run, onOpen }: { run: AgentRunSummaryDto; onOpen(): void }) {
  const t = useT();
  const { proposals } = useRunProposals(run.id);
  if (proposals.length === 0) return null;
  const pending = proposals.filter((proposal) => proposal.status === "pending").length;
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-caption outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
        pending > 0 ? "text-primary-text" : "text-muted-foreground",
      )}
      data-testid="run-proposals-chip"
      onClick={onOpen}
    >
      <FilePenLineIcon className="size-3.5" aria-hidden="true" />
      {pending > 0 ? t.rooms.proposal.onRunPending(pending) : t.rooms.proposal.onRun(proposals.length)}
    </button>
  );
}
