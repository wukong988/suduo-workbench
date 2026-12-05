import type { SessionDto } from "@suduo/client-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import {
  ChevronLeftIcon,
  FileTextIcon,
  FolderGit2Icon,
  ForwardIcon,
  GitForkIcon,
  InfoIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PencilIcon,
  ScanSearchIcon,
  Share2Icon,
  UsersIcon,
} from "lucide-react";
import { useContext, useState } from "react";
import { api } from "../../api/client.js";
import { navigateMobileBack } from "../../app/mobile-nav.js";
import type { StreamNotice } from "../../event-projection/reducer.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { sessionStatusLabel, type SessionUiStatus } from "../../ui/session-status.js";
import { knownAgentName } from "../agents/known-agents.js";
import { WorkModeChoice, type WorkModeValue } from "../collab/WorkModeChoice.js";
import { SessionInfoBody } from "./SessionInfo.js";
import { SessionStatusDot } from "./SessionStatusDot.js";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetDescription,
  BottomSheetFooter,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface MobileSessionHeaderShareActions {
  toRoom?: () => void;
  roundsToRoom?: () => void;
  handoff?: () => void;
  writeHandoff?: () => void;
  snapshot?: () => void;
  reporting?: { enabled: boolean; toggle(): void };
}

/**
 * 手机端会话页顶栏（技术设计 §三、原型 08）：
 * 返回、状态点、两行紧凑标题（标题 + Agent · 需求，点开弹会话信息底部面板）、
 * 「⋯」（原会话头的全部操作，用 AdaptiveMenu）、检查面板按钮（只负责把 URL 改成 `?panel=changes`）。
 */
export function MobileSessionHeader({
  session,
  status,
  backgroundTaskCount,
  requirement,
  projectRoot,
  notices,
  onRename,
  onOpenRequirement,
  onOpenInspector,
  onBack,
  onNavigate,
  onContinue,
  onReview,
  onShare,
  trialId,
  onWorkMode,
}: {
  session: SessionDto;
  status: SessionUiStatus;
  backgroundTaskCount?: number;
  requirement: { title: string | null } | null;
  projectRoot: string;
  notices: readonly StreamNotice[];
  onRename(title: string): void;
  onOpenRequirement(): void;
  /** 点检查面板按钮：手机档只把 URL 改成 `?panel=changes`（面板本身由 M1b 渲染）。 */
  onOpenInspector(): void;
  onBack?: () => void;
  onNavigate(href: string): void;
  onContinue?(): void;
  onReview?(): void;
  onShare?: MobileSessionHeaderShareActions;
  trialId?: string;
  onWorkMode?(session: SessionDto): void;
}) {
  const t = useT();
  const mobile = t.conversation.mobile.header;
  const headerText = t.conversation.header;
  const queryClient = useContext(QueryClientContext);
  const [infoOpen, setInfoOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState(session.title);
  const [workModeOpen, setWorkModeOpen] = useState(false);
  const [workModeDraft, setWorkModeDraft] = useState<WorkModeValue>(() => ({
    workMode: session.workMode === "lead" ? "lead" : "solo",
    workerAgentIds: session.workerAgentIds ?? [],
  }));
  const [savingWorkMode, setSavingWorkMode] = useState(false);

  const agentName = session.agent?.displayName ?? knownAgentName(session.agentId) ?? session.agentId;
  const subtitleParts = [agentName, requirement?.title ?? (requirement !== null ? headerText.requirementFallback : null)].filter(
    (part): part is string => part !== null && part !== "",
  );
  const subtitle = subtitleParts.join(" · ");
  const statusText =
    status === "running" && backgroundTaskCount !== undefined && backgroundTaskCount > 0
      ? headerText.backgroundRunning(backgroundTaskCount)
      : sessionStatusLabel(status);
  const currentWorkMode: WorkModeValue = {
    workMode: session.workMode === "lead" ? "lead" : "solo",
    workerAgentIds: session.workerAgentIds ?? [],
  };
  // 和电脑分工浮层一样：没改动时「保存」置灰。
  const workModeUnchanged =
    workModeDraft.workMode === currentWorkMode.workMode &&
    workModeDraft.workerAgentIds.length === currentWorkMode.workerAgentIds.length &&
    workModeDraft.workerAgentIds.every((id) => currentWorkMode.workerAgentIds.includes(id));
  const workerNames = currentWorkMode.workerAgentIds.map((id) => knownAgentName(id) ?? id);

  const handleBack = () => {
    if (onBack !== undefined) {
      onBack();
      return;
    }
    const location =
      typeof window === "undefined"
        ? { pathname: `/sessions/${session.id}`, searchStr: "" }
        : { pathname: window.location.pathname, searchStr: window.location.search };
    navigateMobileBack({
      location,
      navigateTo: onNavigate,
    });
  };

  const hasShareActions =
    onShare !== undefined &&
    (onShare.toRoom !== undefined ||
      onShare.roundsToRoom !== undefined ||
      onShare.handoff !== undefined ||
      onShare.writeHandoff !== undefined ||
      onShare.snapshot !== undefined ||
      onShare.reporting !== undefined);

  const commitRename = () => {
    const trimmed = renameDraft.trim();
    setRenameOpen(false);
    if (trimmed !== "" && trimmed !== session.title) {
      onRename(trimmed);
    }
  };

  const saveWorkMode = async () => {
    if (savingWorkMode || onWorkMode === undefined) return;
    setSavingWorkMode(true);
    try {
      const saved = await api.setSessionWorkMode(session.id, workModeDraft);
      onWorkMode(saved);
      setWorkModeOpen(false);
    } catch (cause) {
      reportFailure(cause, { surface: "action" });
    } finally {
      setSavingWorkMode(false);
    }
  };

  return (
    <>
      <header
        data-testid="mobile-session-header"
        className="shrink-0 border-b border-border bg-card pt-(--safe-top)"
      >
        <div className="flex min-h-12 items-center gap-1 px-1.5 [@media(max-height:480px)]:min-h-10">
          <button
            type="button"
            aria-label={mobile.back}
            data-testid="mobile-session-back"
            onClick={handleBack}
            className="inline-flex min-h-11 shrink-0 items-center gap-0.5 rounded-sm px-1.5 text-body font-medium text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeftIcon className="size-5" aria-hidden="true" />
            <span>{mobile.back}</span>
          </button>

          <button
            type="button"
            onClick={() => setInfoOpen(true)}
            data-testid="mobile-session-title-trigger"
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-sm px-1 text-left outline-none active:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="relative shrink-0" data-testid="session-status" data-status={status}>
              <SessionStatusDot status={status} />
              {/* 有会话提醒时同电脑「会话信息」按钮上的小圆点，点标题打开信息面板就能看到。 */}
              {notices.length === 0 ? null : (
                <span className="absolute -top-1 -right-1.5 size-1.5 rounded-full bg-warning" aria-hidden="true" data-testid="mobile-session-notice-dot" />
              )}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-section font-semibold leading-tight text-foreground" data-testid="session-title">
                {session.title || t.conversation.untitled}
              </span>
              {subtitle === "" ? null : (
                <span className="truncate text-caption leading-tight text-subtle-foreground" data-testid="mobile-session-subtitle">
                  {subtitle}
                </span>
              )}
            </span>
          </button>

          <div className="flex shrink-0 items-center">
            <AdaptiveMenu modal={false}>
              <AdaptiveMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={mobile.moreActions}
                  data-testid="mobile-session-more"
                  className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MoreHorizontalIcon className="size-5" aria-hidden="true" />
                </button>
              </AdaptiveMenuTrigger>
              <AdaptiveMenuContent
                align="end"
                title={session.title || t.conversation.untitled}
                {...(subtitle === "" ? {} : { subtitle })}
              >
                <AdaptiveMenuItem
                  data-testid="rename-session"
                  onSelect={() => {
                    setRenameDraft(session.title);
                    setRenameOpen(true);
                  }}
                >
                  <PencilIcon />
                  {headerText.rename}
                </AdaptiveMenuItem>
                <AdaptiveMenuItem data-testid="mobile-session-info-action" onSelect={() => setInfoOpen(true)}>
                  <InfoIcon />
                  {mobile.sessionInfo}
                </AdaptiveMenuItem>
                {requirement === null ? null : (
                  <AdaptiveMenuItem data-testid="side-requirement-entry" onSelect={onOpenRequirement}>
                    <FileTextIcon />
                    {mobile.viewRequirement}
                  </AdaptiveMenuItem>
                )}
                {onWorkMode !== undefined && queryClient !== undefined ? (
                  <AdaptiveMenuItem
                    data-testid="mobile-session-work-mode"
                    onSelect={() => {
                      setWorkModeDraft({
                        workMode: session.workMode === "lead" ? "lead" : "solo",
                        workerAgentIds: session.workerAgentIds ?? [],
                      });
                      setWorkModeOpen(true);
                    }}
                  >
                    <UsersIcon />
                    {mobile.workMode}
                  </AdaptiveMenuItem>
                ) : null}
                {trialId === undefined ? null : (
                  <AdaptiveMenuItem
                    data-testid="open-trial"
                    onSelect={() => onNavigate(`/trials/${encodeURIComponent(trialId)}`)}
                  >
                    <GitForkIcon />
                    {mobile.openTrial}
                  </AdaptiveMenuItem>
                )}
                {onReview !== undefined || onContinue !== undefined ? <AdaptiveMenuSeparator /> : null}
                {onReview === undefined ? null : (
                  <AdaptiveMenuItem data-testid="review-session" onSelect={onReview}>
                    <ScanSearchIcon />
                    {t.collab.review.button}
                  </AdaptiveMenuItem>
                )}
                {onContinue === undefined ? null : (
                  <AdaptiveMenuItem data-testid="continue-session" onSelect={onContinue}>
                    <ForwardIcon />
                    {t.sessionLinks.continue.button}
                  </AdaptiveMenuItem>
                )}
                {hasShareActions ? <AdaptiveMenuSeparator /> : null}
                {onShare?.toRoom === undefined ? null : (
                  <AdaptiveMenuItem data-testid="share-to-room" onSelect={onShare.toRoom}>
                    <Share2Icon />
                    {t.sessions.roomShare.menuItem}
                  </AdaptiveMenuItem>
                )}
                {onShare?.roundsToRoom === undefined ? null : (
                  <AdaptiveMenuItem data-testid="share-rounds-to-room" onSelect={onShare.roundsToRoom}>
                    <Share2Icon />
                    {t.sessions.roomShareCard.menuItem}
                  </AdaptiveMenuItem>
                )}
                {onShare?.handoff === undefined ? null : (
                  <AdaptiveMenuItem data-testid="share-handoff" onSelect={onShare.handoff}>
                    <Share2Icon />
                    {t.collab.share.makeHandoff}
                  </AdaptiveMenuItem>
                )}
                {onShare?.writeHandoff === undefined ? null : (
                  <AdaptiveMenuItem data-testid="share-write-handoff" onSelect={onShare.writeHandoff}>
                    <Share2Icon />
                    {t.collab.share.writeHandoff}
                  </AdaptiveMenuItem>
                )}
                {onShare?.snapshot === undefined ? null : (
                  <AdaptiveMenuItem data-testid="share-snapshot" onSelect={onShare.snapshot}>
                    <Share2Icon />
                    {t.collab.share.makeSnapshot}
                  </AdaptiveMenuItem>
                )}
                {onShare?.reporting === undefined ? null : (
                  <AdaptiveMenuItem data-testid="share-reporting" onSelect={onShare.reporting.toggle}>
                    <Share2Icon />
                    {t.collab.share.reporting(onShare.reporting.enabled)}
                  </AdaptiveMenuItem>
                )}
              </AdaptiveMenuContent>
            </AdaptiveMenu>

            <button
              type="button"
              aria-label={mobile.inspector}
              data-testid="mobile-session-inspector"
              onClick={onOpenInspector}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PanelRightIcon className="size-5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {/* 会话信息底部面板（复用 SessionInfoBody + 基础元数据） */}
      <BottomSheet open={infoOpen} onOpenChange={setInfoOpen}>
        <BottomSheetContent showCloseButton data-testid="mobile-session-info-sheet">
          <BottomSheetHeader>
            <BottomSheetTitle>{mobile.sessionInfo}</BottomSheetTitle>
            <BottomSheetDescription className="truncate">{session.title || t.conversation.untitled}</BottomSheetDescription>
          </BottomSheetHeader>

          <dl className="m-0 grid grid-cols-[80px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-md border border-border bg-card p-3 text-small">
            <dt className="text-subtle-foreground">{mobile.agent}</dt>
            <dd className="m-0 font-medium text-foreground">{agentName}</dd>

            <dt className="text-subtle-foreground">{mobile.status}</dt>
            <dd className="m-0 flex items-center gap-1.5 text-foreground">
              <SessionStatusDot status={status} />
              <span>{statusText}</span>
            </dd>

            {requirement === null ? null : (
              <>
                <dt className="text-subtle-foreground">{mobile.requirement}</dt>
                <dd className="m-0">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-left font-medium text-primary-text underline-offset-2 active:underline"
                    onClick={() => {
                      setInfoOpen(false);
                      onOpenRequirement();
                    }}
                  >
                    <FileTextIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{requirement.title ?? headerText.requirementFallback}</span>
                  </button>
                </dd>
              </>
            )}

            {projectRoot === "" ? null : (
              <>
                <dt className="text-subtle-foreground">{mobile.directory}</dt>
                <dd className="m-0 flex min-w-0 items-start gap-1.5 font-mono text-caption text-muted-foreground" data-testid="mobile-session-directory">
                  <FolderGit2Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  {/* 手机上没有悬停看全路径：直接显示完整路径并换行。 */}
                  <span className="min-w-0 [overflow-wrap:anywhere]">{projectRoot}</span>
                </dd>
              </>
            )}

            {onWorkMode === undefined ? null : (
              <>
                <dt className="text-subtle-foreground">{mobile.workMode}</dt>
                <dd className="m-0 min-w-0 text-caption text-muted-foreground" data-testid="mobile-session-work-mode-current">
                  {currentWorkMode.workMode === "lead" ? t.acceptance.workMode.chip(workerNames) : t.acceptance.workMode.solo}
                </dd>
              </>
            )}
          </dl>

          {infoOpen ? <SessionInfoBody session={session} notices={notices} /> : null}
        </BottomSheetContent>
      </BottomSheet>

      {/* 重命名底部面板 */}
      <BottomSheet open={renameOpen} onOpenChange={setRenameOpen}>
        <BottomSheetContent showCloseButton data-testid="mobile-session-rename-sheet">
          <BottomSheetHeader>
            <BottomSheetTitle>{mobile.renameTitle}</BottomSheetTitle>
          </BottomSheetHeader>
          <Input
            data-testid="session-title-input"
            value={renameDraft}
            maxLength={120}
            className="h-11 text-[16px]"
            onChange={(event) => setRenameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                commitRename();
              }
            }}
          />
          <BottomSheetFooter>
            <Button type="button" variant="secondary" className="h-11 flex-1" onClick={() => setRenameOpen(false)}>
              {t.feedback.dialog.cancel}
            </Button>
            <Button type="button" variant="primary" className="h-11 flex-1" onClick={commitRename}>
              {mobile.renameSave}
            </Button>
          </BottomSheetFooter>
        </BottomSheetContent>
      </BottomSheet>

      {/* 分工设置底部面板 */}
      {onWorkMode !== undefined && queryClient !== undefined ? (
        <BottomSheet open={workModeOpen} onOpenChange={setWorkModeOpen}>
          <BottomSheetContent showCloseButton data-testid="mobile-session-work-mode-sheet">
            <BottomSheetHeader>
              <BottomSheetTitle>{mobile.workMode}</BottomSheetTitle>
            </BottomSheetHeader>
            {workModeOpen ? (
              <WorkModeChoice
                leadAgentId={session.agentId}
                leadName={agentName}
                value={workModeDraft}
                onChange={setWorkModeDraft}
                onNavigate={() => setWorkModeOpen(false)}
              />
            ) : null}
            <p className="m-0 text-caption text-subtle-foreground" data-testid="mobile-work-mode-next-turn">{t.acceptance.workMode.nextTurn}</p>
            <BottomSheetFooter>
              <Button type="button" variant="secondary" className="h-11 flex-1" onClick={() => setWorkModeOpen(false)}>
                {t.feedback.dialog.cancel}
              </Button>
              <Button type="button" variant="primary" className="h-11 flex-1" loading={savingWorkMode} disabled={workModeUnchanged} data-testid="mobile-work-mode-save" onClick={() => void saveWorkMode()}>
                {mobile.renameSave}
              </Button>
            </BottomSheetFooter>
          </BottomSheetContent>
        </BottomSheet>
      ) : null}
    </>
  );
}
