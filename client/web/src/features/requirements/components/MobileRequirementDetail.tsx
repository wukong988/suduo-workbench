import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import type { RequirementListItemDto } from "@suduo/client-contracts";
import type { CommentFileDto, UserSummaryDto } from "@suduo/cloud-contracts";
import {
  AlertTriangleIcon,
  AtSignIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  MessageSquareIcon,
  PaperclipIcon,
  PencilIcon,
  PlayIcon,
  SendIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../api/client.js";
import { hasInAppHistory } from "../../../app/mobile-nav.js";
import { usePageChrome } from "../../../app/shell/mobile/page-chrome.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { ConfirmDialog, InlineError } from "../../../feedback/components/index.js";
import type { Failure } from "../../../feedback/types.js";
import { useLossCheck, useT } from "../../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { Markdown } from "../../../ui/markdown.js";
import { showMessage } from "../../../ui/message.js";
import { requirementPriorityLabel } from "../../../ui/requirement-priority.js";
import { requirementStatusLabel } from "../../../ui/requirement-status.js";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetDescription,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusIcon } from "@/components/ui/status-icon";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { RelatedDocs } from "../../project-knowledge/RelatedDocs.js";
import { DepartedMark } from "../../project-members/DepartedMark.js";
import { useProjectPeople } from "../../project-members/queries.js";
import { RequirementRooms } from "../../rooms/sections/RequirementRooms.js";
import { useCloudFeature } from "../cloud-features.js";
import { requirementCode } from "../format.js";
import { requirementKeys } from "../keys.js";
import { VoiceInputButton } from "../../voice/VoiceInputButton.js";
import { appendDictation } from "../../voice/append-dictation.js";
import { useVoiceTerms } from "../../voice/voice-terms.js";
import { useCreateComment, useUpdateRequirement } from "../queries.js";
import { LocalDirectory } from "../RequirementDetailPage.js";
import { ActivityFeed, type ActivityFilter } from "../sections/ActivityFeed.js";
import { AiCollabSection } from "../sections/AiCollab.js";
import { PendingCommentFiles, useCommentFiles, type SentBatch } from "../sections/CommentFiles.js";
import { LocalSessions } from "../sections/LocalSessions.js";
import { MaterialsPanel, renamePastedImage } from "../sections/Materials.js";
import { AssigneeMenu } from "./AssigneeMenu.js";
import { priorityBadgeClass, PriorityMenu } from "./PriorityMenu.js";
import { StatusMenu } from "./StatusMenu.js";
import { UserAvatar } from "./UserAvatar.js";

/** 描述超过这么多字符或行数时在手机详情里默认折叠。 */
const DESCRIPTION_COLLAPSE_CHARS = 480;
const DESCRIPTION_COLLAPSE_LINES = 8;

/**
 * 需求详情的手机形态（技术设计 §4，原型 17 / 17-暗 / 18）：
 * - 单栏卡片排布：标题 + 一行属性摘要（点开底部属性面板）+ 可折叠描述（编辑进 `?edit=description` 全屏页）
 *   + 附件（＋ 选拍照/相册/文件）+ 本机会话 + 讨论 + 代码目录与 AI 协作 + 动态与评论；
 * - 底部固定操作栏「写评论」「开始会话」，写评论展开带 @ 与附件的输入框并贴着 `--keyboard-inset`。
 */
export function MobileRequirementDetail({
  projectId,
  requirement,
  me,
  onStartSession,
  onShownComments,
}: {
  projectId: string;
  requirement: RequirementListItemDto;
  me: UserSummaryDto | null;
  onStartSession(): void;
  onShownComments?(latestCommentAt: string | null): void;
}) {
  const t = useT();
  const text = t.requirementDetail;
  const mobile = text.mobile;
  const navigate = useNavigate();
  const router = useRouter();
  const update = useUpdateRequirement();
  const priorityEnabled = useCloudFeature("requirement_priority");
  const code = requirementCode(requirement.number);

  const editDescription = useSearch({ strict: false }).edit === "description";

  const copyCode = useCallback(() => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) return;
    void clipboard.writeText(code).then(
      () => showMessage(mobile.codeCopied(code), "success"),
      () => undefined,
    );
  }, [code, mobile]);

  const topBarMenu = useMemo(
    () => [
      {
        id: "copy-code",
        label: mobile.copyCode,
        icon: <CopyIcon className="size-4" aria-hidden="true" />,
        onSelect: copyCode,
      },
    ],
    [copyCode, mobile.copyCode],
  );

  usePageChrome(
    editDescription
      ? { hideTopBar: true }
      : {
          title: code,
          menu: topBarMenu,
        },
  );

  const enterDescriptionEdit = () => {
    void navigate({
      to: "/p/$projectId/requirements/$number",
      params: { projectId, number: String(requirement.number) },
      search: { edit: "description" },
    });
  };

  // 进来时是应用内跳转就退回上一页，免得历史里留两条详情页；从深链直达时换成详情页地址。
  const exitDescriptionEdit = () => {
    if (hasInAppHistory()) {
      router.history.back();
      return;
    }
    void navigate({
      to: "/p/$projectId/requirements/$number",
      params: { projectId, number: String(requirement.number) },
      search: {},
      replace: true,
    });
  };

  const [propsOpen, setPropsOpen] = useState(false);
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [sessionsOpen, setSessionsOpen] = useState(requirement.localSessionCount > 0);
  const [moreInfoOpen, setMoreInfoOpen] = useState(false);

  // ---------- 底部评论输入框状态 ----------
  const [composerOpen, setComposerOpen] = useState(false);
  const activityEndRef = useRef<HTMLDivElement>(null);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const voiceTerms = useVoiceTerms(requirement.projectId, [requirement.title]);
  const [error, setError] = useState<Failure | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadFailed, setUploadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const comment = useCreateComment(requirement.id);
  const filesEnabled = useCloudFeature("comment_files");
  const attachments = useCommentFiles(requirement.id);
  const commentFileRef = useRef<HTMLInputElement>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const queryClient = useQueryClient();
  const people = useProjectPeople(projectId, mentionOpen);

  const tooLong = draft.length > 4000;
  const busy = uploading || comment.isPending;
  const canSend = (draft.trim() !== "" || attachments.files.length > 0) && !tooLong && !busy;
  useLossCheck(busy);

  const settleAlreadySent = async (files: readonly CommentFileDto[], body: string): Promise<boolean> => {
    const states = await Promise.all(files.map((file) => api.getCommentFile(file.id).catch(() => null)));
    const sent = states.flatMap((state) => (state !== null && state.commentId !== null ? [state.id] : []));
    if (sent.length === 0) return false;
    attachments.removeByFileIds(sent);
    void queryClient.invalidateQueries({ queryKey: requirementKeys.activity(requirement.id) });
    if (sent.length === files.length) {
      setNotice(text.comments.alreadySent);
    } else {
      setDraft(body);
      setNotice(text.comments.someAlreadySent);
    }
    return true;
  };

  const sendComment = async () => {
    const body = draft.trim();
    if (!canSend) return;
    setError(null);
    setUploadFailed(false);
    setNotice(null);
    let batch: SentBatch = { localIds: [], files: [] };
    if (attachments.files.length > 0) {
      setUploading(true);
      try {
        const uploaded = await attachments.uploadAll();
        if (uploaded === null) {
          setUploadFailed(true);
          return;
        }
        batch = uploaded;
      } finally {
        setUploading(false);
      }
    }
    setDraft("");
    setMentionOpen(false);
    try {
      await comment.mutateAsync({ body, fileIds: batch.files.map((file) => file.id), files: batch.files });
      attachments.removeSent(batch.localIds);
      setComposerOpen(false);
      // 时间线在页面下方、从早到晚排：发表后等新评论取回，把时间线末尾滚到眼前，看得到已经发出去了（UI 走查）。
      void queryClient
        .invalidateQueries({ queryKey: requirementKeys.activity(requirement.id) })
        .then(() => window.requestAnimationFrame(() => activityEndRef.current?.scrollIntoView?.({ block: "end", behavior: "smooth" })));
    } catch (cause) {
      const failure = classifyFailure(cause);
      if (batch.files.length > 0 && failure.status === 400 && (await settleAlreadySent(batch.files, body))) return;
      setDraft(body);
      setError(failure);
    }
  };

  const insertMention = (displayName: string) => {
    const token = `@${displayName} `;
    setDraft((current) => {
      const el = commentInputRef.current;
      if (el !== null && typeof el.selectionStart === "number") {
        const start = el.selectionStart;
        const end = el.selectionEnd ?? start;
        return `${current.slice(0, start)}${token}${current.slice(end)}`;
      }
      return current === "" || current.endsWith(" ") ? `${current}${token}` : `${current} ${token}`;
    });
    setMentionOpen(false);
    commentInputRef.current?.focus();
  };

  if (editDescription) {
    return (
      <MobileDescriptionEditPage
        code={code}
        requirement={requirement}
        saving={update.isPending && update.variables?.patch.summary !== undefined}
        onSave={(summary) => update.mutateAsync({ requirement, patch: { summary } })}
        onExit={exitDescriptionEdit}
      />
    );
  }

  const statusLabel = requirementStatusLabel(requirement.status, t);
  const assigneeName = requirement.assignee?.displayName ?? text.properties.unassigned;

  const pendingComment =
    comment.isPending && comment.variables !== undefined ? (
      <li className="flex gap-2.5 opacity-60" aria-busy="true">
        <UserAvatar user={me} size="lg" className="mt-0.5" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-small font-semibold">
            {me?.displayName ?? text.comments.me}{" "}
            <span className="font-normal text-subtle-foreground">{text.comments.sending}</span>
          </span>
          {comment.variables.body === "" ? null : (
            <div className="rounded-md border border-border bg-card px-3 py-2 text-body whitespace-pre-wrap">
              {comment.variables.body}
            </div>
          )}
          {comment.variables.files.length === 0 ? null : (
            <p className="m-0 text-caption text-subtle-foreground">
              {text.comments.joinNames(comment.variables.files.map((file) => file.fileName))}
            </p>
          )}
        </div>
      </li>
    ) : null;

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background" data-testid="requirement-detail">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-28">
        <div className="flex flex-col gap-3">
          <MobileEditableTitle
            requirement={requirement}
            onSave={(title) => update.mutate({ requirement, patch: { title } })}
          />

          {/* 一行属性摘要：点开底部属性面板（原型 17 / 18） */}
          <button
            type="button"
            data-testid="mobile-properties-summary"
            aria-label={mobile.propertiesSummaryLabel}
            onClick={() => setPropsOpen(true)}
            className="flex min-h-12 w-full items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <StatusIcon status={requirement.status} aria-hidden="true" className="size-4 shrink-0" />
            <span className="shrink-0 text-small font-medium text-foreground">{statusLabel}</span>
            <span className="text-subtle-foreground" aria-hidden="true">·</span>
            {priorityEnabled && requirement.priority != null ? (
              <>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center rounded-xs px-1.5 py-0.5 text-caption font-medium",
                    priorityBadgeClass(requirement.priority),
                  )}
                >
                  {t.requirements.mobile.priorityBadge(requirementPriorityLabel(requirement.priority, t))}
                </span>
                <span className="text-subtle-foreground" aria-hidden="true">·</span>
              </>
            ) : null}
            <span className={cn("min-w-0 flex-1 truncate text-small", requirement.assignee === null && "text-subtle-foreground")}>
              {assigneeName}
            </span>
            <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
            <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
          </button>

          {/* 描述卡片：支持长内容折叠，点编辑进入 ?edit=description 全屏页 */}
          <MobileDescriptionCard
            requirement={requirement}
            currentUserId={me?.id ?? null}
            onEdit={enterDescriptionEdit}
          />

          {/* 附件（材料）区块：手机档标题栏带「＋」选拍照 / 相册 / 文件 */}
          <div className="rounded-lg border border-border bg-card p-4">
            <MaterialsPanel requirementId={requirement.id} />
          </div>

          {/* 本机会话：默认有会话时展开，可折叠 */}
          <section className="overflow-hidden rounded-lg border border-border bg-card" data-testid="mobile-sessions-section">
            <button
              type="button"
              aria-expanded={sessionsOpen}
              onClick={() => setSessionsOpen((current) => !current)}
              className="flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="text-section font-semibold text-foreground">{mobile.sessionsHeading}</span>
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-caption font-medium text-muted-foreground">
                {requirement.localSessionCount}
              </span>
              <ChevronDownIcon
                className={cn("ml-auto size-4 text-subtle-foreground transition-transform", sessionsOpen && "rotate-180")}
                aria-hidden="true"
              />
            </button>
            {sessionsOpen ? (
              <div className="border-t border-border px-4 py-3">
                <LocalSessions projectId={projectId} requirementId={requirement.id} />
              </div>
            ) : null}
          </section>

          {/* 讨论区块 */}
          <div className="rounded-lg border border-border bg-card p-4">
            <RequirementRooms requirement={requirement} me={me} />
          </div>

          {/* 代码目录、关联文档与 AI 协作（可折叠） */}
          <section className="overflow-hidden rounded-lg border border-border bg-card">
            <button
              type="button"
              aria-expanded={moreInfoOpen}
              onClick={() => setMoreInfoOpen((current) => !current)}
              className="flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="text-small font-semibold text-foreground">{mobile.moreInfo}</span>
              <ChevronDownIcon
                className={cn("ml-auto size-4 text-subtle-foreground transition-transform", moreInfoOpen && "rotate-180")}
                aria-hidden="true"
              />
            </button>
            {moreInfoOpen ? (
              <div className="flex flex-col gap-5 border-t border-border px-4 py-3.5">
                <LocalDirectory projectId={projectId} />
                <RelatedDocs
                  projectId={projectId}
                  requirementKey={requirement.number > 0 ? code : null}
                  headingLevel={2}
                />
                <AiCollabSection target={{ kind: "requirement", requirementId: requirement.id }} />
              </div>
            ) : null}
          </section>

          {/* 动态与评论 */}
          <section aria-labelledby="activity-heading" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="activity-heading" className="m-0 text-section font-semibold">
                {mobile.activityAndComments}
              </h2>
              <SegmentedControl<ActivityFilter>
                className="ml-auto"
                size="sm"
                aria-label={text.activity.filterLabel}
                value={filter}
                onValueChange={setFilter}
                options={[
                  { value: "all", label: text.activity.filter.all },
                  {
                    value: "comments",
                    label:
                      requirement.commentCount > 0
                        ? text.activity.filter.commentsWithCount(requirement.commentCount)
                        : text.activity.filter.comments,
                  },
                  { value: "changes", label: text.activity.filter.changes },
                ]}
              />
            </div>
            <ActivityFeed
              requirementId={requirement.id}
              mode="timeline"
              filter={filter}
              footer={pendingComment}
              {...(onShownComments === undefined ? {} : { onShownComments })}
            />
            {/* 滚到这里时给底部操作栏留出位置。 */}
            <div ref={activityEndRef} className="scroll-mb-24" aria-hidden="true" />
          </section>
        </div>
      </div>

      {/* 属性底部面板（原型 18）：复用 StatusMenu / PriorityMenu / AssigneeMenu */}
      <MobilePropertiesSheet
        open={propsOpen}
        onOpenChange={setPropsOpen}
        requirement={requirement}
        me={me}
        priorityEnabled={priorityEnabled}
      />

      {/* 底部固定操作栏 / 评论展开框（贴着 --keyboard-inset） */}
      <div
        data-testid="mobile-detail-action-bar"
        style={{ bottom: "var(--keyboard-inset)" }}
        className="fixed inset-x-0 z-30 border-t border-border bg-card shadow-raised"
      >
        {composerOpen ? (
          <div
            data-testid="mobile-comment-composer"
            className="flex flex-col gap-2 px-4 pt-2.5 pb-[calc(10px+var(--safe-bottom))]"
          >
            {mentionOpen ? (
              <div
                data-testid="mobile-comment-mention-list"
                className="flex items-center gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {people.items.length === 0 ? (
                  <span className="text-caption text-subtle-foreground">{mobile.mentionEmpty}</span>
                ) : (
                  people.items.map((person) => (
                    <button
                      key={person.id}
                      type="button"
                      onClick={() => insertMention(person.displayName)}
                      className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted px-3 text-caption font-medium text-foreground active:bg-muted-strong"
                    >
                      <UserAvatar user={person} size="sm" />
                      <span>{person.displayName}</span>
                    </button>
                  ))
                )}
              </div>
            ) : null}

            <PendingCommentFiles files={attachments.files} busy={busy} onRemove={attachments.remove} />
            {attachments.rejected === null ? null : <InlineError kind="validation">{attachments.rejected}</InlineError>}
            {uploadFailed ? <InlineError kind="upstream_unavailable">{text.comments.uploadFailed}</InlineError> : null}
            {notice === null ? null : (
              <p className="m-0 text-caption text-muted-foreground" role="status" data-testid="comment-notice">
                {notice}
              </p>
            )}
            {error === null ? null : <InlineError kind={error.kind}>{text.comments.sendFailed(error.message)}</InlineError>}
            {tooLong ? <InlineError kind="validation">{text.comments.tooLong}</InlineError> : null}

            <label htmlFor="comment-composer" className="sr-only">
              {text.comments.label}
            </label>
            <Textarea
              ref={commentInputRef}
              id="comment-composer"
              autoFocus
              rows={draft === "" ? 2 : Math.min(6, draft.split("\n").length + 1)}
              placeholder={text.comments.placeholder}
              value={draft}
              readOnly={uploading}
              aria-invalid={tooLong || undefined}
              className="max-h-36 min-h-11 text-[16px] leading-6"
              onChange={(event) => setDraft(event.target.value)}
              onPaste={(event) => {
                if (!filesEnabled) return;
                const files = Array.from(event.clipboardData.files);
                if (files.length === 0) return;
                event.preventDefault();
                attachments.add(files.map((file) => renamePastedImage(file, t)));
              }}
            />

            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label={mobile.mentionMember}
                aria-pressed={mentionOpen}
                data-testid="mobile-comment-mention"
                onClick={() => setMentionOpen((current) => !current)}
                className={cn(
                  "inline-flex size-11 items-center justify-center rounded-md text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
                  mentionOpen && "bg-primary-soft text-primary-text",
                )}
              >
                <AtSignIcon className="size-5" aria-hidden="true" />
              </button>

              {/* 语音输入：转写出的文字接到评论后面，不自动发（需求：语音输入）。 */}
              <VoiceInputButton terms={voiceTerms} onText={(dictated) => setDraft((current) => appendDictation(current, dictated))} />

              {filesEnabled ? (
                <>
                  <button
                    type="button"
                    aria-label={text.comments.addFiles}
                    disabled={busy}
                    data-testid="mobile-comment-attach"
                    onClick={() => commentFileRef.current?.click()}
                    className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground outline-none active:bg-muted disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PaperclipIcon className="size-5" aria-hidden="true" />
                  </button>
                  <input
                    ref={commentFileRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(event) => {
                      const picked = Array.from(event.target.files ?? []);
                      event.target.value = "";
                      if (picked.length > 0) attachments.add(picked);
                    }}
                  />
                </>
              ) : null}

              <div className="flex-1" />

              <button
                type="button"
                aria-label={mobile.collapseComposer}
                data-testid="mobile-comment-close"
                onClick={() => {
                  setMentionOpen(false);
                  setComposerOpen(false);
                }}
                className="inline-flex size-11 items-center justify-center rounded-md text-subtle-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon className="size-5" aria-hidden="true" />
              </button>

              <Button
                variant="primary"
                disabled={!canSend}
                loading={busy}
                className="min-h-11 px-4"
                data-testid="mobile-comment-send"
                onClick={() => void sendComment()}
              >
                <SendIcon className="size-4" aria-hidden="true" />
                {text.comments.submit}
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 px-4 pt-2.5 pb-[calc(10px+var(--safe-bottom))]">
            <Button
              type="button"
              variant="secondary"
              className="min-h-11 w-full justify-center"
              data-testid="mobile-write-comment"
              onClick={() => setComposerOpen(true)}
            >
              <MessageSquareIcon className="size-4" aria-hidden="true" />
              {mobile.writeComment}
            </Button>
            <Button
              type="button"
              variant="primary"
              className="min-h-11 w-full justify-center"
              data-testid="start-session"
              onClick={onStartSession}
            >
              <PlayIcon className="size-4" aria-hidden="true" />
              {text.page.startSession}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 手机标题 ----------

function MobileEditableTitle({
  requirement,
  onSave,
}: {
  requirement: RequirementListItemDto;
  onSave(title: string): void;
}) {
  const text = useT().requirementDetail;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(requirement.title);
  const [error, setError] = useState(false);

  const save = () => {
    const trimmed = draft.trim();
    if (trimmed === "") {
      setError(true);
      return;
    }
    setEditing(false);
    setError(false);
    if (trimmed !== requirement.title) onSave(trimmed);
  };

  if (!editing) {
    return (
      <div className="flex items-start gap-2.5">
        <h1 className="m-0 min-w-0 flex-1 text-page font-semibold break-words text-foreground">
          {requirement.title}
        </h1>
        <button
          type="button"
          aria-label={text.title.edit}
          data-testid="mobile-edit-title"
          onClick={() => {
            setDraft(requirement.title);
            setError(false);
            setEditing(true);
          }}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PencilIcon className="size-4" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor="requirement-title" className="sr-only">
        {text.title.label}
      </label>
      <input
        id="requirement-title"
        autoFocus
        maxLength={200}
        value={draft}
        aria-invalid={error || undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          if (event.target.value.trim() !== "") setError(false);
        }}
        className="min-h-11 w-full rounded-md border border-primary bg-card px-3 text-[16px] font-semibold text-foreground outline-none"
      />
      {error ? <InlineError kind="validation">{text.title.empty}</InlineError> : null}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          onClick={() => {
            setEditing(false);
            setError(false);
          }}
        >
          {text.mobile.cancelTitle}
        </Button>
        <Button type="button" variant="primary" className="min-h-11" onClick={save}>
          {text.mobile.saveTitle}
        </Button>
      </div>
    </div>
  );
}

// ---------- 手机描述展示卡 ----------

function MobileDescriptionCard({
  requirement,
  currentUserId,
  onEdit,
}: {
  requirement: RequirementListItemDto;
  currentUserId: string | null;
  onEdit(): void;
}) {
  const t = useT();
  const text = t.requirementDetail;
  const mobile = text.mobile;
  const [expanded, setExpanded] = useState(false);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const previous = useRef(requirement.summary);

  useEffect(() => {
    if (previous.current !== requirement.summary && requirement.updatedBy.id !== currentUserId) {
      setRemoteNotice(requirement.updatedBy.displayName);
    }
    previous.current = requirement.summary;
  }, [requirement.summary, requirement.updatedBy, currentUserId]);

  const trimmed = requirement.summary.trim();
  const isLong =
    trimmed.length > DESCRIPTION_COLLAPSE_CHARS || trimmed.split("\n").length > DESCRIPTION_COLLAPSE_LINES;

  return (
    <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-4" data-testid="mobile-description-card">
      <div className="flex items-center gap-2">
        <h2 className="m-0 flex-1 text-small font-semibold text-muted-foreground">{text.description.label}</h2>
        <button
          type="button"
          aria-label={text.description.edit}
          data-testid="mobile-edit-description"
          onClick={onEdit}
          className="-my-2 -mr-2 inline-flex size-11 items-center justify-center rounded-md text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PencilIcon className="size-4" aria-hidden="true" />
        </button>
      </div>

      {remoteNotice === null ? null : (
        <div className="flex items-center gap-2 rounded-md bg-primary-soft px-3 py-1.5 text-small text-primary-text" role="status">
          <span className="flex-1">{text.description.updatedBy(remoteNotice)}</span>
          <Button size="sm" variant="ghost" onClick={() => setRemoteNotice(null)}>
            {text.description.dismiss}
          </Button>
        </div>
      )}

      {trimmed === "" ? (
        <button
          type="button"
          onClick={onEdit}
          className="rounded-md border border-dashed border-border px-3 py-3 text-left text-body text-subtle-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          {text.description.add}
        </button>
      ) : (
        <div className="flex flex-col gap-2">
          <div className={cn("text-body", isLong && !expanded && "max-h-56 overflow-hidden")}>
            <Markdown text={requirement.summary} />
          </div>
          {isLong ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
              className="inline-flex min-h-11 items-center self-start text-small font-medium text-primary-text outline-none"
            >
              {expanded ? mobile.collapseDescription : mobile.expandDescription}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

// ---------- 手机全屏描述编辑页（?edit=description） ----------

function MobileDescriptionEditPage({
  code,
  requirement,
  saving,
  onSave,
  onExit,
}: {
  code: string;
  requirement: RequirementListItemDto;
  saving: boolean;
  onSave(summary: string): Promise<unknown>;
  onExit(): void;
}) {
  const t = useT();
  const text = t.requirementDetail;
  const mobile = text.mobile;
  const [draft, setDraft] = useState(requirement.summary);
  const [base, setBase] = useState(requirement.summary);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const submitted = useRef(new Set<string>());

  const dirty = draft !== base;
  const changedUnderneath = requirement.summary !== base && !submitted.current.has(requirement.summary);

  const handleBack = () => {
    if (saving) return;
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    onExit();
  };

  const handleSave = async () => {
    if (draft === requirement.summary) {
      onExit();
      return;
    }
    submitted.current.add(draft);
    try {
      await onSave(draft);
      onExit();
    } catch {
      // 失败提示由数据层统一给出；保持编辑态不丢内容。
    }
  };

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      data-testid="mobile-description-edit-page"
    >
      <header className="shrink-0 border-b border-border bg-card pt-(--safe-top)">
        <div className="flex h-11 items-center gap-1 px-1.5">
          <button
            type="button"
            aria-label={t.shell.mobile.back}
            data-testid="mobile-desc-edit-back"
            onClick={handleBack}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeftIcon className="size-5" aria-hidden="true" />
          </button>
          <span className="min-w-0 flex-1 truncate text-section font-semibold text-foreground">
            {mobile.editDescriptionTitle(code)}
          </span>
          <Button
            type="button"
            variant="primary"
            loading={saving}
            className="mr-1 min-h-11 shrink-0 px-4"
            data-testid="mobile-desc-edit-save"
            onClick={() => void handleSave()}
          >
            {text.description.save}
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 pb-[calc(16px+var(--safe-bottom)+var(--keyboard-inset))]" data-testid="description-editor">
        {changedUnderneath ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-small" role="status">
            <AlertTriangleIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span className="flex-1">{text.description.changedUnderneath(requirement.updatedBy.displayName)}</span>
            <Button
              size="sm"
              variant="ghost"
              className="min-h-11"
              onClick={() => {
                setDraft(requirement.summary);
                setBase(requirement.summary);
              }}
            >
              {text.description.loadLatest}
            </Button>
            <Button size="sm" variant="ghost" className="min-h-11" onClick={() => setBase(requirement.summary)}>
              {text.description.keepMine}
            </Button>
          </div>
        ) : null}

        <label htmlFor="requirement-summary" className="sr-only">
          {text.description.label}
        </label>
        <Textarea
          id="requirement-summary"
          autoFocus
          maxLength={4000}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className="min-h-64 flex-1 resize-none font-mono text-[16px] leading-6"
        />
        <div className="flex items-center justify-end text-caption text-subtle-foreground">
          <span>{draft.length}/4000</span>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={mobile.discardDescriptionTitle}
        description={mobile.discardDescriptionBody}
        confirmLabel={mobile.discardChanges}
        onConfirm={() => {
          setConfirmDiscard(false);
          onExit();
        }}
      />
    </div>
  );
}

// ---------- 手机属性底部面板（原型 18） ----------

function MobilePropertiesSheet({
  open,
  onOpenChange,
  requirement,
  me,
  priorityEnabled,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  requirement: RequirementListItemDto;
  me: UserSummaryDto | null;
  priorityEnabled: boolean;
}) {
  const t = useT();
  const text = t.requirementDetail.properties;
  const mobile = t.requirementDetail.mobile;
  const update = useUpdateRequirement();
  const code = requirementCode(requirement.number);
  const statusLabel = requirementStatusLabel(requirement.status, t);
  const assigneeName = requirement.assignee?.displayName ?? text.unassigned;

  return (
    <BottomSheet open={open} onOpenChange={onOpenChange}>
      <BottomSheetContent showCloseButton data-testid="mobile-properties-sheet">
        <BottomSheetHeader className="border-b border-border pb-3">
          <BottomSheetTitle>{mobile.propertiesTitle(code)}</BottomSheetTitle>
          <BottomSheetDescription className="sr-only">{text.label}</BottomSheetDescription>
        </BottomSheetHeader>

        <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          <StatusMenu
            status={requirement.status}
            pending={update.isPending && update.variables?.patch.status !== undefined}
            onChange={(status) => update.mutate({ requirement, patch: { status } })}
            trigger={
              <button
                type="button"
                data-testid="mobile-prop-status"
                className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none active:bg-muted"
              >
                <span className="text-small text-subtle-foreground">{text.status}</span>
                <span className="ml-auto flex items-center gap-1.5 text-small font-medium text-foreground">
                  <StatusIcon status={requirement.status} aria-hidden="true" className="size-4" />
                  <span>{statusLabel}</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
              </button>
            }
          />

          {priorityEnabled ? (
            <PriorityMenu
              priority={requirement.priority ?? null}
              pending={update.isPending && update.variables?.patch.priority !== undefined}
              onChange={(priority) => update.mutate({ requirement, patch: { priority } })}
              trigger={
                <button
                  type="button"
                  data-testid="mobile-prop-priority"
                  className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none active:bg-muted"
                >
                  <span className="text-small text-subtle-foreground">{text.priority}</span>
                  <span className="ml-auto flex items-center gap-1.5">
                    {requirement.priority == null ? (
                      <span className="text-small text-subtle-foreground">
                        {requirementPriorityLabel(null, t)}
                      </span>
                    ) : (
                      <span
                        className={cn(
                          "inline-flex items-center rounded-xs px-1.5 py-0.5 text-caption font-medium",
                          priorityBadgeClass(requirement.priority),
                        )}
                      >
                        {requirementPriorityLabel(requirement.priority, t)}
                      </span>
                    )}
                  </span>
                  <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                </button>
              }
            />
          ) : null}

          <AssigneeMenu
            projectId={requirement.projectId}
            assignee={requirement.assignee}
            currentUserId={me?.id ?? null}
            onChange={(assignee) => update.mutate({ requirement, patch: { assigneeId: assignee?.id ?? null }, assignee })}
          >
            <button
              type="button"
              data-testid="mobile-prop-assignee"
              className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none active:bg-muted"
            >
              <span className="text-small text-subtle-foreground">{text.assignee}</span>
              <span className="ml-auto flex min-w-0 items-center gap-1.5 text-small font-medium text-foreground">
                <UserAvatar user={requirement.assignee} size="sm" />
                <span className={cn("truncate", requirement.assignee === null && "font-normal text-subtle-foreground")}>
                  {assigneeName}
                </span>
                <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
            </button>
          </AssigneeMenu>

          <div className="flex min-h-12 items-center gap-3 px-3.5 py-2.5">
            <span className="text-small text-subtle-foreground">{mobile.boardSource}</span>
            <span className="ml-auto text-small text-foreground">{mobile.boardSourceSuDuo}</span>
          </div>

          <div className="flex min-h-12 items-center gap-3 px-3.5 py-2.5">
            <span className="text-small text-subtle-foreground">{text.number}</span>
            <span className="ml-auto font-mono text-caption text-foreground">{code}</span>
          </div>

          <div className="flex min-h-12 items-center gap-3 px-3.5 py-2.5">
            <span className="text-small text-subtle-foreground">{text.created}</span>
            <span className="ml-auto truncate text-caption text-muted-foreground">
              {requirement.createdBy.displayName} ·{" "}
              <time title={formatDateTime(requirement.createdAt)}>{formatRelativeTime(requirement.createdAt)}</time>
            </span>
          </div>

          <div className="flex min-h-12 items-center gap-3 px-3.5 py-2.5">
            <span className="text-small text-subtle-foreground">{text.updated}</span>
            <span className="ml-auto truncate text-caption text-muted-foreground">
              {requirement.updatedBy.displayName} ·{" "}
              <time title={formatDateTime(requirement.updatedAt)}>{formatRelativeTime(requirement.updatedAt)}</time>
            </span>
          </div>
        </div>
      </BottomSheetContent>
    </BottomSheet>
  );
}
