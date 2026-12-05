import type { RoomShareCardExcerptRole } from "@suduo/cloud-contracts";
import {
  AlertTriangleIcon,
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleIcon,
  CopyIcon,
  CornerUpRightIcon,
  CpuIcon,
  FileDiffIcon,
  FileSearchIcon,
  FolderTreeIcon,
  GlobeIcon,
  HandIcon,
  KeyRoundIcon,
  RotateCwIcon,
  SearchIcon,
  Share2Icon,
  SquareIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import type {
  FileChangeEntry,
  PlanStepView,
  StepStatus,
  TimelineStep,
  TurnBlock,
  TurnPlan,
  TurnTimeline,
} from "../../../event-projection/timeline.js";
import { useT } from "../../../i18n/provider.js";
import { Markdown } from "../../../ui/markdown.js";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { collapseEmptyThinking, formatElapsed, stepGroupSummary, turnSummaryText } from "./describe.js";
import { RoomReadTitle, SessionReadTitle } from "../session-links.js";
import { StreamUserEntry, type NoticeStreamContext } from "./NoticeMessage.js";

/**
 * 一个回合（需求 §4.5「对话流」）：文字段落与步骤组按时间交错；计划在最前实时勾选；
 * 文件改动是卡片，点开在检查面板看 diff；结束时一行摘要；失败时错误卡带「重试」。
 */
export interface TurnViewActions {
  /** 当前本机项目 ID：供用户气泡加载 `.suduo/attachments/` 缩略图与原图。 */
  projectId?: string;
  /** 当前会话关联的远程项目 ID：供消息里的讨论标签直接生成房间链接。 */
  remoteProjectId?: string | null;
  /** 当前项目已知的房间名表（房间 ID → 房间名）：供 suduo_room_read 步骤显示房间名。 */
  roomNames?: ReadonlyMap<string, string>;
  /** 单击非图片附件卡片时在右侧检查面板打开预览。 */
  onOpenAttachment?(path: string): void;
  /** 在系统文件管理器中定位附件。 */
  onRevealAttachment?(path: string): void;
  onOpenChange?(path: string): void;
  onViewChanges?(): void;
  onRetry?(turn: TurnTimeline): void;
  /** 选的模型不可用时（A4）：打开输入框底栏的模型菜单换一个。 */
  onSwitchModel?(): void;
  /** 回到这一轮开始前（用回合前的自动存档还原）。 */
  onRestoreBefore?(turn: TurnTimeline): void;
  /** 认证失败（没登录、Key 无效）时去这家 Agent 详情页的「接入」（A3，需求 4.10）。 */
  onOpenAccess?(): void;
  /** 把这一轮的回答分享到讨论（讨论与会话互通 S3）；未传时不显示。 */
  onShareTurn?(roundIndex: number): void;
  /** 把选中的一段文字分享到讨论（讨论与会话互通 S3）。 */
  onShareExcerpt?(excerpt: { roundIndex: number; role: RoomShareCardExcerptRole; text: string }): void;
  /** 把选中的一段文字引用到当前会话输入框（讨论与会话互通 S3）。 */
  onQuoteToInput?(selectedText: string, roundIndex: number): void;
  /** Codex 报回的是绝对路径：显示时换成项目内相对路径。 */
  displayPath?(path: string): string;
}

export function TurnView({
  turn,
  slot,
  now,
  actions,
  noticeContext,
  roundIndex,
  userRoundIndex,
}: {
  turn: TurnTimeline;
  /** 需求动作卡等挂在回合末尾的内容。 */
  slot?: ReactNode;
  now: number;
  actions: TurnViewActions;
  noticeContext?: NoticeStreamContext;
  /** 这一轮对应的回合序号（从 1 开始；用于分享到讨论与选区引用）。 */
  roundIndex?: number;
  /** 回合内插进来的用户消息对应的回合序号映射。 */
  userRoundIndex?: ReadonlyMap<string, number>;
}) {
  const t = useT();
  const lastIndex = turn.blocks.length - 1;
  const visible = turn.blocks.filter((block) => block.kind !== "text" || block.text.trim() !== "");
  const thinking = turn.status === "running" && visible.length === 0 && turn.plan === null;
  return (
    <article
      className="flex flex-col gap-3"
      data-turn-id={turn.turnId ?? undefined}
      data-testid="turn"
      data-status={turn.status}
      data-session-selectable={roundIndex === undefined ? undefined : "agent"}
      data-selectable-id={roundIndex === undefined ? undefined : `turn:${turn.id}`}
      data-round-index={roundIndex === undefined ? undefined : String(roundIndex)}
    >
      {turn.roomSource === undefined ? null : (
        <p
          className="m-0 inline-flex w-fit items-center gap-1.5 rounded-sm bg-primary-soft px-2 py-0.5 text-caption text-primary-text"
          title={t.conversation.turn.replyToRoomHint(turn.roomSource.roomName)}
          data-testid="turn-reply-to-room"
          data-room-id={turn.roomSource.roomId}
        >
          <CornerUpRightIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t.conversation.turn.replyToRoom}</span>
        </p>
      )}
      {turn.trigger === "agent" ? (
        <p className="m-0 text-caption text-subtle-foreground" data-testid="turn-agent-triggered">{t.conversation.turn.agentTriggered}</p>
      ) : null}
      {turn.truncatedHead ? (
        <p className="m-0 text-caption text-subtle-foreground">{t.conversation.turn.truncatedHead}</p>
      ) : null}
      {turn.plan === null ? null : <PlanChecklist plan={turn.plan} running={turn.status === "running"} />}
      {thinking ? (
        <p className="m-0 inline-flex items-center gap-2 text-small text-muted-foreground" role="status">
          <Spinner size="sm" />
          {t.conversation.turn.thinking}
        </p>
      ) : null}
      {turn.blocks.map((block, index) => (
        <Block
          key={block.id}
          block={block}
          live={turn.status === "running" && index === lastIndex}
          now={now}
          actions={actions}
          noticeContext={noticeContext}
          userRoundIndex={userRoundIndex}
          fallbackRoundIndex={roundIndex}
        />
      ))}
      {turn.error === null ? null : turn.error.retrying ? (
        <p className="m-0 inline-flex items-center gap-2 text-small text-warning" role="status">
          <RotateCwIcon className="size-3.5 animate-spin [animation-duration:2s]" aria-hidden="true" />
          {turn.error.message}
        </p>
      ) : (
        <ErrorCard
          message={turn.error.message}
          onRetry={actions.onRetry === undefined ? undefined : () => actions.onRetry?.(turn)}
          onSwitchModel={turn.error.modelUnavailable === true ? actions.onSwitchModel : undefined}
          onOpenAccess={turn.error.access === true ? actions.onOpenAccess : undefined}
        />
      )}
      {slot === undefined || slot === null ? null : (
        <div data-testid="assistant-turn-slot">{slot}</div>
      )}
      {turn.status === "running" || (turn.status === "failed" && turn.summary.filesChanged === 0) ? null : (
        <TurnFooter
          turn={turn}
          roundIndex={roundIndex}
          onViewChanges={actions.onViewChanges}
          onRestoreBefore={actions.onRestoreBefore === undefined ? undefined : () => actions.onRestoreBefore?.(turn)}
          onShareTurn={
            actions.onShareTurn === undefined || roundIndex === undefined
              ? undefined
              : () => actions.onShareTurn?.(roundIndex)
          }
        />
      )}
    </article>
  );
}

function Block({
  block,
  live,
  now,
  actions,
  noticeContext,
  userRoundIndex,
  fallbackRoundIndex,
}: {
  block: TurnBlock;
  live: boolean;
  now: number;
  actions: TurnViewActions;
  noticeContext?: NoticeStreamContext | undefined;
  userRoundIndex?: ReadonlyMap<string, number> | undefined;
  fallbackRoundIndex?: number | undefined;
}) {
  switch (block.kind) {
    case "text":
      if (block.text.trim() === "") return null;
      return (
        <div className="min-w-0 text-body text-foreground" data-testid="assistant-text">
          <Markdown text={block.text} />
        </div>
      );
    case "steps":
      return <StepGroup steps={block.steps} live={live} now={now} roomNames={actions.roomNames} />;
    case "file-change":
      return (
        <FileChangeCard
          changes={block.changes}
          status={block.status}
          onOpen={actions.onOpenChange}
          displayPath={actions.displayPath ?? ((path) => path)}
        />
      );
    case "user":
      return (
        <StreamUserEntry
          message={block.message}
          inline
          actions={actions}
          roundIndex={userRoundIndex?.get(block.message.id) ?? fallbackRoundIndex}
          {...(noticeContext === undefined ? {} : { noticeContext })}
        />
      );
  }
}

// ---------- 步骤组 ----------

function StepGroup({
  steps,
  live,
  now,
  roomNames,
}: {
  steps: TimelineStep[];
  live: boolean;
  now: number;
  roomNames?: ReadonlyMap<string, string> | undefined;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const running = steps.find((step) => step.status === "running");
  const waiting = steps.some((step) => step.status === "waiting");
  const failed = steps.some((step) => step.status === "failed" || (step.exitCode !== null && step.exitCode !== 0));
  // 电脑 / 平板：进行中默认展开最后一组，或本组仍有后台步骤在跑时保持展开；手机档默认收起，点开再看（技术设计 §三）。
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? (!phone && (live || running?.background === true) && (running !== undefined || waiting));
  const started = Math.min(...steps.map((step) => step.startedTs));

  return (
    <section className="rounded-md border border-border bg-card" data-testid="turn-card">
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-9 w-full items-center gap-2 rounded-md px-3 py-1.5 text-left text-small outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
        onClick={() => setToggled(!open)}
      >
        <ChevronRightIcon className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", open && "rotate-90")} aria-hidden="true" />
        {running !== undefined ? (
          <>
            <Spinner size="sm" className="text-primary-text" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{running.title}</span>
            <span className="shrink-0 font-mono text-caption text-subtle-foreground">{formatElapsed(now - started)}</span>
          </>
        ) : waiting ? (
          <>
            <HandIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{t.conversation.turn.waiting}</span>
          </>
        ) : (
          <>
            {failed ? (
              <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            ) : (
              <CheckIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{stepGroupSummary(steps, t)}</span>
          </>
        )}
      </button>
      {open ? (
        <ol className="m-0 flex list-none flex-col gap-0.5 border-t border-border p-1.5">
          {collapseEmptyThinking(steps, t).map((step) => (
            <StepRow key={step.id} step={step} now={now} roomNames={roomNames} />
          ))}
        </ol>
      ) : null}
    </section>
  );
}

const STEP_ICON: Record<TimelineStep["kind"], typeof TerminalIcon> = {
  command: TerminalIcon,
  read: FileSearchIcon,
  search: SearchIcon,
  list: FolderTreeIcon,
  thinking: BrainIcon,
  tool: WrenchIcon,
  web: GlobeIcon,
  approval: HandIcon,
  other: CircleDashedIcon,
};

function StepRow({
  step,
  now,
  roomNames,
}: {
  step: TimelineStep;
  now: number;
  roomNames?: ReadonlyMap<string, string> | undefined;
}) {
  const t = useT();
  const text = t.conversation.turn;
  const hasBody = step.output.trim() !== "" || (step.kind === "command" && step.detail !== "");
  const [open, setOpen] = useState(false);
  const Icon = STEP_ICON[step.kind];
  const duration = step.durationMs ?? (step.endedTs === null ? null : step.endedTs - step.startedTs);
  return (
    <li className="flex flex-col" data-testid="tool-card" data-status={step.status}>
      <button
        type="button"
        disabled={!hasBody}
        aria-expanded={hasBody ? open : undefined}
        className="flex min-h-7 items-center gap-2 rounded-sm px-1.5 text-left text-small outline-none enabled:hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
        onClick={() => setOpen((value) => !value)}
      >
        <StepStatusMark status={step.status} />
        {step.kind === "approval" ? null : <Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />}
        <span className={cn("min-w-0 flex-1 truncate", step.status === "running" ? "text-foreground" : "text-muted-foreground")}>
          {step.sessionRead !== undefined ? (
            <SessionReadTitle read={step.sessionRead} />
          ) : step.roomRead !== undefined ? (
            <RoomReadTitle read={step.roomRead} {...(roomNames === undefined ? {} : { roomNames })} />
          ) : (
            step.title
          )}
          {step.progress === null ? null : <span className="text-subtle-foreground"> · {step.progress}</span>}
        </span>
        {step.note === undefined ? null : (
          <span className="shrink-0 rounded-xs bg-muted px-1 text-caption text-muted-foreground" data-testid="tool-consent-note">
            {step.note}
          </span>
        )}
        {step.exitCode !== null && step.exitCode !== 0 ? (
          <span className="shrink-0 rounded-xs bg-danger-soft px-1 font-mono text-caption text-danger">{text.exitCode(step.exitCode)}</span>
        ) : null}
        {step.status === "aborted" && step.kind !== "approval" ? <span className="shrink-0 text-caption text-subtle-foreground">{text.unfinished}</span> : null}
        <span className="w-12 shrink-0 text-right font-mono text-caption text-subtle-foreground">
          {step.status === "running" ? formatElapsed(now - step.startedTs) : duration !== null && duration >= 1000 ? formatElapsed(duration) : ""}
        </span>
      </button>
      {open && hasBody ? <StepBody step={step} /> : null}
    </li>
  );
}

function StepBody({ step }: { step: TimelineStep }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  if (step.kind === "thinking") {
    return (
      <div className="ml-9 border-l border-border py-1 pl-3 text-small text-muted-foreground max-md:ml-2">
        <Markdown text={step.output} />
      </div>
    );
  }
  const output =
    step.output.length > OUTPUT_TAIL_CHARS
      ? `${t.conversation.turn.outputTruncated(OUTPUT_TAIL_CHARS)}\n${step.output.slice(-OUTPUT_TAIL_CHARS)}`
      : step.output;
  const copyText = [step.detail, output].filter((part) => part.trim() !== "").join("\n");
  const copy = () => {
    void navigator.clipboard
      ?.writeText(copyText)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };
  return (
    <div className="relative mt-1 mb-1.5 ml-9 overflow-hidden rounded-sm bg-code-bg max-md:ml-0">
      {step.detail === "" ? null : (
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5 font-mono text-caption text-foreground">
          <div className="min-w-0 flex-1 overflow-x-auto whitespace-pre">
            <span className="select-none text-subtle-foreground">$ </span>
            {step.detail}
          </div>
          <button
            type="button"
            data-testid="step-copy-output"
            onClick={copy}
            className="inline-flex shrink-0 items-center gap-1 rounded-xs px-1.5 py-0.5 font-sans text-caption text-subtle-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-8"
          >
            {copied ? <CheckIcon className="size-3" aria-hidden="true" /> : <CopyIcon className="size-3" aria-hidden="true" />}
            <span>{copied ? t.conversation.mobile.stream.copied : t.conversation.mobile.stream.copy}</span>
          </button>
        </div>
      )}
      {output.trim() === "" ? null : (
        <div className="relative">
          {step.detail === "" ? (
            <button
              type="button"
              data-testid="step-copy-output"
              onClick={copy}
              className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1 rounded-xs bg-card/85 px-1.5 py-0.5 font-sans text-caption text-subtle-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {copied ? <CheckIcon className="size-3" aria-hidden="true" /> : <CopyIcon className="size-3" aria-hidden="true" />}
              <span>{copied ? t.conversation.mobile.stream.copied : t.conversation.mobile.stream.copy}</span>
            </button>
          ) : null}
          <pre className="m-0 max-h-72 overflow-x-auto overflow-y-auto px-2.5 py-2 font-mono text-caption leading-[18px] whitespace-pre-wrap text-muted-foreground max-md:whitespace-pre">
            {output}
          </pre>
        </div>
      )}
    </div>
  );
}

/** 步骤输出只显示末尾这么多字符。 */
const OUTPUT_TAIL_CHARS = 20_000;

function StepStatusMark({ status }: { status: StepStatus }) {
  const label = useT().conversation.turn.stepStatus;
  switch (status) {
    case "running":
      return <Spinner size="sm" className="text-primary-text" />;
    case "waiting":
      return <HandIcon className="size-3.5 shrink-0 text-warning" aria-label={label.waiting} />;
    case "completed":
      return <CheckIcon className="size-3.5 shrink-0 text-success" aria-label={label.completed} />;
    case "failed":
      return <XIcon className="size-3.5 shrink-0 text-danger" aria-label={label.failed} />;
    case "declined":
      return <XIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-label={label.declined} />;
    case "aborted":
      return <SquareIcon className="size-3 shrink-0 text-subtle-foreground" aria-label={label.aborted} />;
  }
}

// ---------- 改动卡 ----------

function FileChangeCard({
  changes,
  status,
  onOpen,
  displayPath,
}: {
  changes: FileChangeEntry[];
  status: StepStatus;
  onOpen?: ((path: string) => void) | undefined;
  displayPath(path: string): string;
}) {
  const text = useT().conversation.turn.changes;
  if (changes.length === 0) {
    return status === "running" ? (
      <p className="m-0 inline-flex items-center gap-2 text-small text-muted-foreground">
        <Spinner size="sm" />
        {text.writing}
      </p>
    ) : null;
  }
  const additions = changes.reduce((sum, change) => sum + change.additions, 0);
  const deletions = changes.reduce((sum, change) => sum + change.deletions, 0);
  const rejected = status === "declined" || status === "failed" || status === "aborted";
  return (
    <section className={cn("rounded-md border border-border bg-card", rejected && "opacity-70")} data-testid="change-card">
      <header className="flex h-9 items-center gap-2 border-b border-border px-3 text-small">
        <FileDiffIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" />
        <span className="font-medium text-foreground">
          {(status === "declined"
            ? text.title.declined
            : status === "failed"
              ? text.title.failed
              : status === "aborted"
                ? text.title.aborted
                : status === "running"
                  ? text.title.running
                  : text.title.done)(changes.length)}
        </span>
        <DiffStat additions={additions} deletions={deletions} />
      </header>
      <ul className="m-0 flex list-none flex-col p-1">
        {changes.map((change) => (
          <li key={change.path}>
            <button
              type="button"
              disabled={onOpen === undefined}
              className="flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-small outline-none enabled:hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
              onClick={() => onOpen?.(change.path)}
              title={onOpen === undefined ? displayPath(change.path) : text.viewInInspector(displayPath(change.path))}
            >
              <span className="w-8 shrink-0 text-caption text-subtle-foreground">{text.kind[change.kind]}</span>
              {/* 从左边截断：长路径也能看到文件名。 */}
              <span className="min-w-0 flex-1 truncate text-left font-mono text-caption text-foreground" dir="rtl">
                <bdi>{change.movePath === null ? displayPath(change.path) : `${displayPath(change.path)} → ${displayPath(change.movePath)}`}</bdi>
              </span>
              <DiffStat additions={change.additions} deletions={change.deletions} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="ml-auto shrink-0 font-mono text-caption">
      <span className="text-diff-add-fg">+{additions}</span> <span className="text-diff-del-fg">−{deletions}</span>
    </span>
  );
}

// ---------- 计划 ----------

function PlanChecklist({ plan, running }: { plan: TurnPlan; running: boolean }) {
  const text = useT().conversation.turn.plan;
  const done = plan.steps.filter((step) => step.status === "completed").length;
  return (
    <section className="rounded-md border border-border bg-card px-3 py-2.5" data-testid="plan-checklist" aria-label={text.label}>
      <header className="mb-1.5 flex items-center gap-2 text-small">
        <span className="font-medium text-foreground">{text.label}</span>
        <span className="text-caption text-subtle-foreground">
          {done}/{plan.steps.length}
        </span>
      </header>
      {plan.explanation === null ? null : <p className="m-0 mb-1.5 text-small text-muted-foreground">{plan.explanation}</p>}
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {plan.steps.map((step, index) => (
          <li key={`${index}:${step.text}`} className="flex items-start gap-2 text-small">
            <PlanMark status={step.status} running={running} />
            <span className={cn(step.status === "completed" ? "text-subtle-foreground line-through" : "text-foreground")}>{step.text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function PlanMark({ status, running }: { status: PlanStepView["status"]; running: boolean }) {
  const text = useT().conversation.turn.plan;
  if (status === "completed") return <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-success" aria-label={text.completed} />;
  if (status === "in_progress" && running) return <Spinner size="sm" className="mt-0.5 text-primary-text" />;
  return <CircleIcon className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground" aria-label={status === "in_progress" ? text.inProgress : text.pending} />;
}

// ---------- 结束 ----------

function ErrorCard({
  message,
  onRetry,
  onSwitchModel,
  onOpenAccess,
}: {
  message: string;
  onRetry?: (() => void) | undefined;
  onSwitchModel?: (() => void) | undefined;
  onOpenAccess?: (() => void) | undefined;
}) {
  const text = useT().conversation.turn.error;
  // 点过一次就不能再点：避免连点把同一句话排进队列好几份。
  const [retried, setRetried] = useState(false);
  return (
    <div className="flex items-start gap-2.5 rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 max-md:flex-wrap" role="alert" data-testid="turn-error">
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-1 max-md:basis-[calc(100%-1.75rem)]">
        <p className="m-0 text-small font-medium text-foreground">{text.title}</p>
        <p className="m-0 text-small break-words text-muted-foreground">{message}</p>
      </div>
      {onSwitchModel === undefined ? null : (
        <Button size="sm" variant="secondary" className="max-md:h-11 max-md:flex-1" onClick={onSwitchModel} data-testid="turn-error-switch-model">
          <CpuIcon />
          {text.switchModel}
        </Button>
      )}
      {onOpenAccess === undefined ? null : (
        <Button size="sm" variant="secondary" className="max-md:h-11 max-md:flex-1" onClick={onOpenAccess} data-testid="turn-error-open-access">
          <KeyRoundIcon />
          {text.openAccess}
        </Button>
      )}
      {onRetry === undefined ? null : (
        <Button
          size="sm"
          variant="secondary"
          className="max-md:h-11 max-md:flex-1"
          disabled={retried}
          onClick={() => {
            setRetried(true);
            onRetry();
          }}
        >
          <RotateCwIcon />
          {retried ? text.retried : text.retry}
        </Button>
      )}
    </div>
  );
}

function TurnFooter({
  turn,
  roundIndex,
  onViewChanges,
  onRestoreBefore,
  onShareTurn,
}: {
  turn: TurnTimeline;
  roundIndex?: number | undefined;
  onViewChanges?: (() => void) | undefined;
  onRestoreBefore?: (() => void) | undefined;
  onShareTurn?: (() => void) | undefined;
}) {
  const t = useT();
  return (
    // 对话栏窄时（或英文较长）按钮整体换到下一行，不在按钮文字中间折行。
    <footer className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-subtle-foreground" data-testid="turn-summary">
      <span className="flex min-w-0 items-center gap-2">
        {turn.status === "completed" ? (
          <CheckIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <SquareIcon className="size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
        )}
        <span>{turnSummaryText(turn, t)}</span>
      </span>
      {turn.summary.filesChanged > 0 && onViewChanges !== undefined ? (
        <button type="button" className="rounded-xs px-1 whitespace-nowrap text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={onViewChanges}>
          {t.conversation.turn.viewChanges}
        </button>
      ) : null}
      {turn.summary.filesChanged > 0 && onRestoreBefore !== undefined ? (
        <button type="button" className="rounded-xs px-1 whitespace-nowrap text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={onRestoreBefore}>
          {t.conversation.turn.restoreBefore}
        </button>
      ) : null}
      {onShareTurn !== undefined ? (
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-xs px-1 whitespace-nowrap text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="turn-share-to-room"
          data-round-index={roundIndex === undefined ? undefined : String(roundIndex)}
          onClick={onShareTurn}
        >
          <Share2Icon className="size-3" aria-hidden="true" />
          {t.conversation.turn.shareToRoom}
        </button>
      ) : null}
    </footer>
  );
}
