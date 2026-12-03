import type { SessionDto } from "@suduo/client-contracts";
import { Link } from "@tanstack/react-router";
import { FileTextIcon, FolderGit2Icon, ForwardIcon, GitForkIcon, PanelLeftOpenIcon, PanelRightIcon, PencilIcon, ScanSearchIcon, Share2Icon } from "lucide-react";
import { useState } from "react";
import { useTouchDevice } from "../../app/touch.js";
import type { StreamNotice } from "../../event-projection/reducer.js";
import { useLossCheck, useT } from "../../i18n/provider.js";
import { sessionStatusLabel, type SessionUiStatus } from "../../ui/session-status.js";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { WorkModeButton } from "../collab/WorkModeChoice.js";
import { SessionInfoButton } from "./SessionInfo.js";
import { SessionStatusDot } from "./SessionStatusDot.js";

/**
 * 会话头（需求 §4.5）：标题（原地重命名）、关联需求、代码目录、状态；
 * 会话信息（本会话挂的能力、运行提示——模型配置类提示收在这里，不进对话流）；右侧开关检查面板（⌘J）。
 */
export function SessionHeader({
  session,
  status,
  backgroundTaskCount,
  requirement,
  projectRoot,
  notices,
  inspectorOpen,
  onRename,
  onOpenRequirement,
  onToggleInspector,
  onExpandList,
  onContinue,
  onReview,
  onShare,
  trialId,
  onWorkMode,
}: {
  session: SessionDto;
  status: SessionUiStatus;
  /** 前台回合已结束、仅剩后台子 Agent / 后台任务在跑时的任务数。 */
  backgroundTaskCount?: number;
  requirement: { title: string | null } | null;
  projectRoot: string;
  notices: readonly StreamNotice[];
  inspectorOpen: boolean;
  onRename(title: string): void;
  onOpenRequirement(): void;
  onToggleInspector(): void;
  /** 会话列表已收起时由会话页传入，在头部左上角提供展开按钮。 */
  onExpandList?(): void;
  /** 交给另一个 Agent 接着做（多 Agent 协作 S7）；不传时不显示（房间任务、已删除的会话）。 */
  onContinue?(): void;
  /** 请另一个 Agent 评审（多 Agent 协作 S9）；不传时不显示（房间任务、评审会话、已删除的会话）。 */
  onReview?(): void;
  /**
   * 共享到…（多 Agent 协作 S11 + 讨论与会话互通 C1 / S3）：
   * - `toRoom`：主会话且 session_shares_v1 开启时显示「共享到讨论…」；
   * - `roundsToRoom`：主会话且 room_share_cards_v1 开启时显示「分享回合到讨论…」；
   * - `handoff` / `writeHandoff` / `snapshot` / `reporting`：需求会话才有。
   */
  onShare?: {
    toRoom?: () => void;
    roundsToRoom?: () => void;
    handoff?: () => void;
    writeHandoff?: () => void;
    snapshot?: () => void;
    reporting?: { enabled: boolean; toggle(): void };
  };
  /** 并行试做的一版：比较视图的链接（多 Agent 协作 S10）。 */
  trialId?: string;
  /** 分工（主理与执行 4.12）：只有主线会话能改；不传时不显示（子会话、评审、试做、房间任务、已删除的会话）。 */
  onWorkMode?(session: SessionDto): void;
}) {
  const t = useT();
  const text = t.conversation.header;
  const touch = useTouchDevice();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  // 正在改名时别的标签页切了语言：等改完再按新语言重建，免得改到一半的标题丢掉。
  useLossCheck(editing);
  const commit = () => {
    setEditing(false);
    const title = draft.trim();
    if (title !== "" && title !== session.title) onRename(title);
  };
  const folder = projectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? projectRoot;

  return (
    <header className={cn("flex h-[52px] shrink-0 items-center gap-3 border-b border-border pr-3", onExpandList ? "pl-3" : "pl-5")}>
      {onExpandList === undefined ? null : (
        <Button
          size="icon-sm"
          variant="ghost"
          type="button"
          aria-label={t.conversation.list.expand}
          title={touch ? t.conversation.list.expand : t.conversation.list.expandTitle}
          data-testid="session-list-expand"
          onClick={onExpandList}
        >
          <PanelLeftOpenIcon />
        </Button>
      )}
      <SessionStatusDot status={status} />
      {editing ? (
        <>
          <label htmlFor="session-title-input" className="sr-only">{text.titleLabel}</label>
          <input
            id="session-title-input"
            data-testid="session-title-input"
            className="h-8 min-w-0 flex-1 rounded-sm border border-primary bg-card px-2 text-body font-semibold text-foreground outline-none touch:text-[16px]"
            value={draft}
            maxLength={120}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                commit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setEditing(false);
              }
            }}
          />
        </>
      ) : (
        <div className="group/title flex min-w-0 items-center gap-1">
          <h1 className="m-0 truncate text-body font-semibold text-foreground" data-testid="session-title" title={session.title}>
            {session.title}
          </h1>
          {/* 用哪家 Agent 开工（多 Agent S5）；Codex 是默认，不标。 */}
          {session.agentId === "codex" ? null : <AgentChip name={session.agent?.displayName ?? session.agentId} />}
          <button
            type="button"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-subtle-foreground opacity-0 outline-none group-hover/title:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring touch:opacity-100"
            data-testid="rename-session"
            aria-label={text.rename}
            title={text.rename}
            onClick={() => {
              setDraft(session.title);
              setEditing(true);
            }}
          >
            <PencilIcon className="size-3.5" />
          </button>
        </div>
      )}
      <span className="shrink-0 text-caption text-subtle-foreground" data-testid="session-status" data-status={status}>
        {status === "running" && backgroundTaskCount !== undefined && backgroundTaskCount > 0
          ? text.backgroundRunning(backgroundTaskCount)
          : sessionStatusLabel(status)}
      </span>
      {requirement === null ? null : (
        <button
          type="button"
          className="inline-flex h-6 min-w-0 max-w-64 items-center gap-1 rounded-sm bg-muted px-2 text-caption text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          title={text.requirementHint}
          data-testid="side-requirement-entry"
          onClick={onOpenRequirement}
        >
          <FileTextIcon className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{requirement.title ?? text.requirementFallback}</span>
        </button>
      )}
      {onWorkMode !== undefined && session.workMode === "lead" ? <WorkModeButton session={session} onChanged={onWorkMode} /> : null}
      <div className="flex-1" />
      {projectRoot === "" ? null : (
        <span className="hidden min-w-0 items-center gap-1 font-mono text-caption text-subtle-foreground lg:inline-flex" title={projectRoot}>
          <FolderGit2Icon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{folder}</span>
        </span>
      )}
      {/* 会话信息：本会话挂的能力（C1-5a）与运行提示（模型配置类提示收在这里，不进对话流）。 */}
      <SessionInfoButton session={session} notices={notices} />
      {trialId === undefined ? null : (
        <Button asChild size="sm" variant="ghost">
          <Link to="/trials/$trialId" params={{ trialId }} data-testid="open-trial">
            <GitForkIcon />
            {t.collab.trial.pageTitle}
          </Link>
        </Button>
      )}
      {onShare !== undefined &&
      (onShare.toRoom !== undefined ||
        onShare.roundsToRoom !== undefined ||
        onShare.handoff !== undefined ||
        onShare.writeHandoff !== undefined ||
        onShare.snapshot !== undefined ||
        onShare.reporting !== undefined) ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={onShare.toRoom !== undefined || onShare.roundsToRoom !== undefined ? t.sessions.roomShare.menuLabel : t.collab.share.menu}
              title={onShare.toRoom !== undefined || onShare.roundsToRoom !== undefined ? t.sessions.roomShare.menuLabel : t.collab.share.menu}
              data-testid="share-session"
            >
              <Share2Icon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {onShare.toRoom === undefined ? null : (
              <DropdownMenuItem onSelect={onShare.toRoom} data-testid="share-to-room">
                {t.sessions.roomShare.menuItem}
              </DropdownMenuItem>
            )}
            {onShare.roundsToRoom === undefined ? null : (
              <DropdownMenuItem onSelect={onShare.roundsToRoom} data-testid="share-rounds-to-room">
                {t.sessions.roomShareCard.menuItem}
              </DropdownMenuItem>
            )}
            {(onShare.toRoom !== undefined || onShare.roundsToRoom !== undefined) &&
            (onShare.handoff !== undefined ||
              onShare.writeHandoff !== undefined ||
              onShare.snapshot !== undefined ||
              onShare.reporting !== undefined) ? (
              <DropdownMenuSeparator />
            ) : null}
            {onShare.handoff === undefined ? null : (
              <DropdownMenuItem onSelect={onShare.handoff} data-testid="share-handoff">
                {t.collab.share.makeHandoff}
              </DropdownMenuItem>
            )}
            {onShare.writeHandoff === undefined ? null : (
              <DropdownMenuItem onSelect={onShare.writeHandoff} data-testid="share-write-handoff">
                {t.collab.share.writeHandoff}
              </DropdownMenuItem>
            )}
            {onShare.snapshot === undefined ? null : (
              <DropdownMenuItem onSelect={onShare.snapshot} data-testid="share-snapshot">
                {t.collab.share.makeSnapshot}
              </DropdownMenuItem>
            )}
            {onShare.reporting === undefined ? null : (
              <DropdownMenuItem onSelect={onShare.reporting.toggle} title={t.collab.share.reportingHint} data-testid="share-reporting">
                {t.collab.share.reporting(onShare.reporting.enabled)}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {onWorkMode !== undefined && session.workMode !== "lead" ? <WorkModeButton session={session} onChanged={onWorkMode} /> : null}
      {onReview === undefined ? null : (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t.collab.review.button}
          title={t.collab.review.button}
          data-testid="review-session"
          onClick={onReview}
        >
          <ScanSearchIcon />
        </Button>
      )}
      {onContinue === undefined ? null : (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t.sessionLinks.continue.button}
          title={t.sessionLinks.continue.button}
          data-testid="continue-session"
          onClick={onContinue}
        >
          <ForwardIcon />
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={inspectorOpen ? text.closeInspector : text.openInspector}
            aria-pressed={inspectorOpen}
            className={cn(inspectorOpen && "bg-muted text-foreground")}
            onClick={onToggleInspector}
          >
            <PanelRightIcon />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {text.inspector} <Kbd>⌘J</Kbd>
        </TooltipContent>
      </Tooltip>
    </header>
  );
}

export function AgentChip({ name }: { name: string }) {
  const t = useT();
  return (
    <span className="inline-flex shrink-0 items-center rounded-sm bg-muted px-1.5 py-0.5 text-caption text-muted-foreground" title={t.agents.badge(name)} data-testid="session-agent">
      {name}
    </span>
  );
}
