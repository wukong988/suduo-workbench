import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import type { RequirementListItemDto } from "@suduo/client-contracts";
import type { CommentFileDto, UserSummaryDto } from "@suduo/cloud-contracts";
import {
  AlertTriangleIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  PaperclipIcon,
  PencilIcon,
  PlayIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api/client.js";
import { settingsQuery } from "../../app/queries.js";
import { useSessionLauncher } from "../../app/shell/SessionLauncher.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError, PageFailure } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useLossCheck, useT } from "../../i18n/provider.js";
import type { Messages } from "../../i18n/messages/index.js";
import { Markdown } from "../../ui/markdown.js";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "@/ui/layout-tier";
import { useCloudFeature } from "./cloud-features.js";
import { AssigneeMenu } from "./components/AssigneeMenu.js";
import { DepartedMark } from "../project-members/DepartedMark.js";
import { MobileRequirementDetail } from "./components/MobileRequirementDetail.js";
import { MediaGallery } from "../../components/media-viewer/gallery.js";
import { VoiceInputButton } from "../voice/VoiceInputButton.js";
import { appendDictation } from "../voice/append-dictation.js";
import { useVoiceTerms } from "../voice/voice-terms.js";
import { PriorityMenu } from "./components/PriorityMenu.js";
import { StatusMenu } from "./components/StatusMenu.js";
import { UserAvatar } from "./components/UserAvatar.js";
import { requirementCode } from "./format.js";
import { requirementKeys } from "./keys.js";
import { useCreateComment, useRequirement, useRequirementIdByRef, useUpdateRequirement } from "./queries.js";
import { useReadMarker } from "./read-marker.js";
import { ActivityFeed, type ActivityFilter } from "./sections/ActivityFeed.js";
import { LocalSessions } from "./sections/LocalSessions.js";
import { AiCollabSection } from "./sections/AiCollab.js";
import { PendingCommentFiles, useCommentFiles, type SentBatch } from "./sections/CommentFiles.js";
import { MaterialsPanel, renamePastedImage } from "./sections/Materials.js";
import { RequirementRooms } from "../rooms/sections/RequirementRooms.js";
import { RelatedDocs } from "../project-knowledge/RelatedDocs.js";
import { formatDateTime, formatRelativeTime } from "../../ui/format.js";

/**
 * 需求详情（原型 Detail）：左栏标题、描述、材料与确认版、活动；右栏属性、本机代码目录、本机会话。
 * 编辑时他人也改了同一处：不拒绝保存，只告诉你谁改了，并给「载入最新」或「保留我的」两个选择（ADR-0004）。
 */
export function RequirementDetailPage({ projectId, numberRef }: { projectId: string; numberRef: string }) {
  const text = useT().requirementDetail.page;
  const navigate = useNavigate();
  const ref = useRequirementIdByRef(projectId, numberRef);
  const { requirement, detail } = useRequirement(ref.id);

  // 旧链接（UUID）或跨项目链接：换成规范地址。
  useEffect(() => {
    if (requirement === undefined) return;
    if (requirement.projectId !== projectId || numberRef !== String(requirement.number)) {
      void navigate({
        to: "/p/$projectId/requirements/$number",
        params: { projectId: requirement.projectId, number: String(requirement.number) },
        replace: true,
      });
    }
  }, [navigate, numberRef, projectId, requirement]);

  if (ref.invalid || (ref.id === null && ref.lookup.isError) || (requirement === undefined && detail.isError)) {
    const failure = classifyFailure(ref.lookup.error ?? detail.error);
    const label = ref.number === null ? text.quotedRef(numberRef) : requirementCode(ref.number);
    const notFound = ref.invalid || ref.notFound || failure.status === 404;
    const toBoard = () => void navigate({ to: "/p/$projectId/requirements", params: { projectId } });
    return (
      <div className="flex flex-1 items-center justify-center">
        <PageFailure
          failure={
            notFound
              ? { ...failure, kind: "not_found", message: text.notFound(label) }
              : { ...failure, message: text.openFailed(label, failure.message) }
          }
          route={{ outlet: "page", durationMs: 0, politeness: "assertive" }}
          actionLabel={notFound ? text.backToBoard : text.retry}
          onAction={notFound ? toBoard : () => void (ref.id === null ? ref.lookup.refetch() : detail.refetch())}
        />
      </div>
    );
  }

  if (requirement === undefined) return <DetailSkeleton />;
  return <DetailBody projectId={projectId} requirement={requirement} />;
}

function DetailBody({ projectId, requirement }: { projectId: string; requirement: RequirementListItemDto }) {
  const text = useT().requirementDetail;
  const phone = useLayoutTier() === "phone";
  const navigate = useNavigate();
  const fromList = useRouterState({ select: (state) => state.location.state.fromList === true });
  const settings = useQuery(settingsQuery);
  const launcher = useSessionLauncher();
  const update = useUpdateRequirement();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  // 标题、描述正在编辑或评论还没发出去时，别的标签页切了语言：等这些处理完再按新语言重建，免得丢掉。
  useLossCheck(hasUnsavedWork);
  const me: UserSummaryDto | null =
    settings.data?.session?.user === undefined ? null : { id: settings.data.session.user.id, displayName: settings.data.session.user.displayName };
  const code = requirementCode(requirement.number);

  const onShownComments = useReadMarker(requirement.id, requirement.projectId);

  const back = () => {
    // 从看板 / 列表进来的回退即可（保留原位置与筛选）；直接打开的换成看板。
    if (fromList) {
      window.history.back();
      return;
    }
    void navigate({ to: "/p/$projectId/requirements", params: { projectId } });
  };

  const startSession = () =>
    launcher.launch({
      kind: "requirement",
      remoteProjectId: projectId,
      requirementId: requirement.id,
      subject: `${code} ${requirement.title}`,
    });

  // 详情页上 1–7 也能直接改状态（不在输入框里时）。
  useEffect(() => {
    if (phone) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"]') !== null) return;
      if (event.key === "Escape") {
        // 标题、描述正在编辑或评论还没发出去时，Esc 不离开页面，免得草稿丢失。
        if (hasUnsavedWork()) return;
        back();
        return;
      }
      if (!/^[1-7]$/.test(event.key)) return;
      const statuses = ["draft", "in_refinement", "ready_for_development", "in_development", "in_testing", "completed", "on_hold"] as const;
      const next = statuses[Number(event.key) - 1];
      if (next === undefined || next === requirement.status) return;
      event.preventDefault();
      update.mutate({ requirement, patch: { status: next } });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (phone) {
    return (
      // 附件与评论里的文件在文件查看器里一起左右切换（需求：文件查看器 R2）。
      <MediaGallery>
        <MobileRequirementDetail
          projectId={projectId}
          requirement={requirement}
          me={me}
          onStartSession={startSession}
          onShownComments={onShownComments}
        />
      </MediaGallery>
    );
  }

  return (
    <MediaGallery>
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden" data-testid="requirement-detail">
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-4 pl-5">
        <nav aria-label={text.page.breadcrumb} className="flex min-w-0 items-center gap-1.5 text-small">
          <Link
            to="/p/$projectId/requirements"
            params={{ projectId }}
            className="text-muted-foreground no-underline hover:text-foreground"
            onClick={(event) => {
              if (fromList) {
                event.preventDefault();
                back();
              }
            }}
          >
            {text.page.requirements}
          </Link>
          <ChevronRightIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" />
          <span className="font-mono text-caption text-foreground" aria-current="page">{code}</span>
        </nav>
        <div className="flex-1" />
        <Button variant="primary" onClick={startSession} data-testid="start-session">
          <PlayIcon />
          {text.page.startSession}
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1120px] gap-10 px-8 py-6">
          <div className="flex min-w-0 flex-1 flex-col gap-8">
            <div className="flex flex-col gap-3">
              <EditableTitle requirement={requirement} onSave={(title) => update.mutate({ requirement, patch: { title } })} />
              <CompactProperties requirement={requirement} me={me} />
              <DescriptionEditor
                requirement={requirement}
                currentUserId={me?.id ?? null}
                saving={update.isPending && update.variables?.patch.summary !== undefined}
                onSave={(summary) => update.mutateAsync({ requirement, patch: { summary } })}
              />
            </div>
            <MaterialsPanel requirementId={requirement.id} />
            <RequirementRooms requirement={requirement} me={me} />
            <section aria-labelledby="activity-heading" className="flex flex-col gap-4">
              <div className="flex items-center gap-3">
                <h2 id="activity-heading" className="m-0 text-section font-semibold">{text.activity.heading}</h2>
                {/* 这是筛选（同一列表换口径），不是切换面板的标签页：用分段选择，读屏按单选组读出。 */}
                <SegmentedControl<ActivityFilter>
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
              <CommentThread requirementId={requirement.id} me={me} filter={filter} onShownComments={onShownComments} />
            </section>
          </div>
          <PropertiesRail projectId={projectId} requirement={requirement} me={me} />
        </div>
      </div>
    </div>
    </MediaGallery>
  );
}

function hasUnsavedWork(): boolean {
  if (document.querySelector('#requirement-title, [data-testid="description-editor"]') !== null) return true;
  // 评论框里待发的文件也算没发出的内容。
  if (document.querySelector('[data-testid="comment-pending-files"] li') !== null) return true;
  const comment = document.querySelector<HTMLTextAreaElement>("#comment-composer");
  return comment !== null && comment.value.trim() !== "";
}

// ---------- 标题 ----------

function EditableTitle({ requirement, onSave }: { requirement: RequirementListItemDto; onSave(title: string): void }) {
  const text = useT().requirementDetail.title;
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
      <h1
        className="group/title m-0 -mx-1.5 cursor-text rounded-sm px-1.5 text-display font-semibold break-words hover:bg-muted"
        onClick={() => {
          setDraft(requirement.title);
          setEditing(true);
        }}
      >
        {requirement.title}
        <button
          type="button"
          className="ml-2 inline-flex size-6 items-center justify-center rounded-sm align-middle text-subtle-foreground opacity-0 group-hover/title:opacity-100 focus-visible:opacity-100 touch:opacity-100"
          aria-label={text.edit}
          onClick={(event) => {
            event.stopPropagation();
            setDraft(requirement.title);
            setEditing(true);
          }}
        >
          <PencilIcon className="size-3.5" />
        </button>
      </h1>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="requirement-title" className="sr-only">{text.label}</label>
      <input
        id="requirement-title"
        autoFocus
        maxLength={200}
        className="-mx-1.5 rounded-sm border border-primary bg-card px-1.5 text-display font-semibold text-foreground outline-none"
        value={draft}
        aria-invalid={error || undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          // 拼音输入按回车是上屏，不是保存。
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            save();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setEditing(false);
            setError(false);
          }
        }}
      />
      {error ? <InlineError kind="validation">{text.empty}</InlineError> : null}
    </div>
  );
}

// ---------- 描述 ----------

function DescriptionEditor({
  requirement,
  currentUserId,
  saving,
  onSave,
}: {
  requirement: RequirementListItemDto;
  currentUserId: string | null;
  saving: boolean;
  onSave(summary: string): Promise<unknown>;
}) {
  const text = useT().requirementDetail.description;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // 开始编辑时看到的版本：服务端描述变了就提示，不拦截保存。
  const [base, setBase] = useState("");
  // 他人改了描述时记下是谁（显示名），提示文字按当前语言渲染。
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const previous = useRef(requirement.summary);
  // 自己提交过的内容：保存中（乐观更新）或失败后点「重试」时描述会变成它，不算「他人也改了」。
  const submitted = useRef(new Set<string>());

  // 没在编辑时，他人改了描述：原地更新，并提示一句是谁改的。
  useEffect(() => {
    if (previous.current !== requirement.summary && !editing && requirement.updatedBy.id !== currentUserId) {
      setRemoteNotice(requirement.updatedBy.displayName);
    }
    previous.current = requirement.summary;
  }, [requirement.summary, requirement.updatedBy, editing, currentUserId]);

  const begin = () => {
    setDraft(requirement.summary);
    setBase(requirement.summary);
    setRemoteNotice(null);
    submitted.current.clear();
    setEditing(true);
  };
  const cancel = () => setEditing(false);
  const save = async () => {
    if (draft === requirement.summary) {
      setEditing(false);
      return;
    }
    submitted.current.add(draft);
    try {
      await onSave(draft);
      setEditing(false);
    } catch {
      // 失败提示由数据层统一给出（带重试）；保持编辑态，内容不丢。
    }
  };
  const changedUnderneath = editing && requirement.summary !== base && !submitted.current.has(requirement.summary);

  if (!editing) {
    return (
      <div className="flex flex-col gap-2">
        {remoteNotice === null ? null : (
          <div className="flex items-center gap-2 rounded-md bg-primary-soft px-3 py-1.5 text-small text-primary-text" role="status">
            <span className="flex-1">{text.updatedBy(remoteNotice)}</span>
            <Button size="sm" variant="ghost" onClick={() => setRemoteNotice(null)}>{text.dismiss}</Button>
          </div>
        )}
        {requirement.summary.trim() === "" ? (
          <button
            type="button"
            className="rounded-md border border-dashed border-border px-3 py-3 text-left text-body text-subtle-foreground outline-none hover:border-border-strong hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={begin}
          >
            {text.add}
          </button>
        ) : (
          <div className="group/desc relative -mx-3 rounded-md px-3 py-1 hover:bg-muted/60">
            <div className="text-body touch:pr-20">
              <Markdown text={requirement.summary} />
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="absolute top-1 right-1 opacity-0 group-hover/desc:opacity-100 focus-visible:opacity-100 touch:opacity-100"
              onClick={begin}
            >
              <PencilIcon />
              {text.edit}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2" data-testid="description-editor">
      {changedUnderneath ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-small" role="status">
          <AlertTriangleIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
          <span className="flex-1">
            {text.changedUnderneath(requirement.updatedBy.displayName)}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setDraft(requirement.summary);
              setBase(requirement.summary);
            }}
          >
            {text.loadLatest}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setBase(requirement.summary)}>
            {text.keepMine}
          </Button>
        </div>
      ) : null}
      <label htmlFor="requirement-summary" className="sr-only">{text.label}</label>
      <Textarea
        id="requirement-summary"
        autoFocus
        rows={Math.min(24, Math.max(6, draft.split("\n").length + 1))}
        maxLength={4000}
        className="font-mono text-small"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }
        }}
      />
      <div className="flex items-center gap-2">
        <span className="text-caption text-subtle-foreground">
          {text.hint({ save: <Kbd key="save">⌘⏎</Kbd>, discard: <Kbd key="discard">Esc</Kbd> })}
        </span>
        <span className="ml-auto text-caption text-subtle-foreground">{draft.length}/4000</span>
        <Button size="sm" variant="ghost" onClick={cancel}>{text.discard}</Button>
        <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>{text.save}</Button>
      </div>
    </div>
  );
}

// ---------- 活动与评论 ----------

function CommentThread({
  requirementId,
  me,
  filter,
  onShownComments,
}: {
  requirementId: string;
  me: UserSummaryDto | null;
  filter: ActivityFilter;
  onShownComments?(latestCommentAt: string | null): void;
}) {
  const t = useT();
  const text = t.requirementDetail.comments;
  const comment = useCreateComment(requirementId);
  // 云端支持评论文件时（需求附件评论文件与优先级 4.2）才能附文件；较早的云端照旧只能写字。
  const filesEnabled = useCloudFeature("comment_files");
  const attachments = useCommentFiles(requirementId);
  const fileRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<Failure | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadFailed, setUploadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const tooLong = draft.length > 4000;
  const busy = uploading || comment.isPending;
  const canSend = (draft.trim() !== "" || attachments.files.length > 0) && !tooLong && !busy;
  // 发送中输入框已经清空，发不出去时要把正文放回来；这时重建，放回的那一步会落空、正文丢掉：别的标签页切语言时等它回来。
  useLossCheck(busy);

  const send = async () => {
    const body = draft.trim();
    if (!canSend) return;
    setError(null);
    setUploadFailed(false);
    setNotice(null);
    // 点发送时才上传文件（R7）：上传这一刻列表里的文件；有没传上去的，评论不发出，失败的标在列表里，再点发送只补传它们。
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
    try {
      await comment.mutateAsync({ body, fileIds: batch.files.map((file) => file.id), files: batch.files });
      attachments.removeSent(batch.localIds);
    } catch (cause) {
      const failure = classifyFailure(cause);
      // 文件已随别的评论发出（多半是上次发送其实成功了、只是响应没回来）：查清楚、告知，不让人卡在反复失败里（ADR-0004 告知而非只拒绝）。
      if (batch.files.length > 0 && failure.status === 400 && (await settleAlreadySent(batch.files, body))) return;
      // 发不出去：把内容放回输入框（已传好的文件编号留着，再发不重传），原地提示，可直接再发。
      setDraft(body);
      setError(failure);
    }
  };

  /** 发评论被拒时看看这些文件是不是已经挂在评论上了；是的话从待发列表拿掉、刷新时间线并说明。返回是否处理了。 */
  const settleAlreadySent = async (files: readonly CommentFileDto[], body: string): Promise<boolean> => {
    const states = await Promise.all(files.map((file) => api.getCommentFile(file.id).catch(() => null)));
    const sent = states.flatMap((state) => (state !== null && state.commentId !== null ? [state.id] : []));
    if (sent.length === 0) return false;
    attachments.removeByFileIds(sent);
    void queryClient.invalidateQueries({ queryKey: requirementKeys.activity(requirementId) });
    if (sent.length === files.length) {
      // 整条评论其实已经发出：不再放回正文，免得重复发一条。
      setNotice(text.alreadySent);
    } else {
      setDraft(body);
      setNotice(text.someAlreadySent);
    }
    return true;
  };

  const addFiles = (files: readonly File[]) => {
    if (files.length > 0) attachments.add(files);
  };
  const voiceTerms = useVoiceTerms(null);

  const pending =
    comment.isPending && comment.variables !== undefined ? (
      <li className="flex gap-2.5 opacity-60" aria-busy="true">
        <UserAvatar user={me} size="lg" className="mt-0.5" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-small font-semibold">{me?.displayName ?? text.me} <span className="font-normal text-subtle-foreground">{text.sending}</span></span>
          {comment.variables.body === "" ? null : (
            <div className="rounded-md border border-border bg-card px-3 py-2 text-body whitespace-pre-wrap">{comment.variables.body}</div>
          )}
          {comment.variables.files.length === 0 ? null : (
            <p className="m-0 text-caption text-subtle-foreground">
              {text.joinNames(comment.variables.files.map((file) => file.fileName))}
            </p>
          )}
        </div>
      </li>
    ) : null;

  return (
    <>
      <ActivityFeed requirementId={requirementId} mode="timeline" filter={filter} footer={pending} {...(onShownComments === undefined ? {} : { onShownComments })} />
      <div className="flex gap-2.5">
        <UserAvatar user={me} size="lg" className="mt-1" />
        <div
          className={cn(
            "flex min-w-0 flex-1 flex-col gap-2 rounded-md",
            dragging && "outline-2 outline-dashed outline-primary/50",
          )}
          data-testid="comment-composer"
          onDragOver={(event) => {
            if (!filesEnabled || !Array.from(event.dataTransfer.types).includes("Files")) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={(event) => {
            if (!filesEnabled) return;
            event.preventDefault();
            setDragging(false);
            addFiles(Array.from(event.dataTransfer.files));
          }}
        >
          <label htmlFor="comment-composer" className="sr-only">{text.label}</label>
          <Textarea
            id="comment-composer"
            rows={draft === "" ? 2 : Math.min(12, draft.split("\n").length + 1)}
            placeholder={dragging ? text.dropToAttach : text.placeholder}
            value={draft}
            // 上传途中正文已经取好：只读，免得补写的字在发出后被清掉。
            readOnly={uploading}
            aria-invalid={tooLong || undefined}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={(event) => {
              if (!filesEnabled) return;
              const files = Array.from(event.clipboardData.files);
              if (files.length === 0) return;
              // 收下这次粘贴：附件区的页面级粘贴监听看到 defaultPrevented 就不再传成附件。
              event.preventDefault();
              addFiles(files.map((file) => renamePastedImage(file, t)));
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <PendingCommentFiles files={attachments.files} busy={busy} onRemove={attachments.remove} />
          {attachments.rejected === null ? null : <InlineError kind="validation">{attachments.rejected}</InlineError>}
          {uploadFailed ? <InlineError kind="upstream_unavailable">{text.uploadFailed}</InlineError> : null}
          {notice === null ? null : (
            <p className="m-0 text-caption text-muted-foreground" role="status" data-testid="comment-notice">{notice}</p>
          )}
          {error === null ? null : <InlineError kind={error.kind}>{text.sendFailed(error.message)}</InlineError>}
          {tooLong ? <InlineError kind="validation">{text.tooLong}</InlineError> : null}
          <div className="flex items-center justify-end gap-2">
            {filesEnabled ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="mr-auto"
                  disabled={busy}
                  onClick={() => fileRef.current?.click()}
                >
                  <PaperclipIcon />
                  {text.addFiles}
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    addFiles(files);
                  }}
                />
              </>
            ) : null}
            {uploading ? <span className="text-caption text-subtle-foreground" role="status">{text.uploading}</span> : null}
            {/* 语音输入：转写出的文字接到评论后面，不自动发（需求：语音输入）。 */}
            <VoiceInputButton terms={voiceTerms} onText={(dictated) => setDraft((current) => appendDictation(current, dictated))} />
            <Button size="sm" variant="primary" disabled={!canSend} loading={busy} onClick={() => void send()}>
              {text.submit}
              <Kbd className="ml-1">⌘⏎</Kbd>
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

// ---------- 右栏属性 ----------

/** 窄屏（右栏收起）时标题下的一行：状态、优先级、负责人仍能直接改。 */
function CompactProperties({ requirement, me }: { requirement: RequirementListItemDto; me: UserSummaryDto | null }) {
  const text = useT().requirementDetail.properties;
  const update = useUpdateRequirement();
  const priorityEnabled = useCloudFeature("requirement_priority");
  return (
    <div className="-ml-2 flex items-center gap-3 text-small lg:hidden">
      <StatusMenu
        status={requirement.status}
        pending={update.isPending && update.variables?.patch.status !== undefined}
        onChange={(status) => update.mutate({ requirement, patch: { status } })}
      />
      {priorityEnabled ? (
        <PriorityMenu
          priority={requirement.priority ?? null}
          pending={update.isPending && update.variables?.patch.priority !== undefined}
          onChange={(priority) => update.mutate({ requirement, patch: { priority } })}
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
          className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
          aria-label={text.assigneeButton(requirement.assignee?.displayName ?? text.unassigned)}
        >
          <UserAvatar user={requirement.assignee} />
          <span className={cn(requirement.assignee === null && "text-subtle-foreground")}>
            {requirement.assignee?.displayName ?? text.unassigned}
          </span>
          <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
        </button>
      </AssigneeMenu>
    </div>
  );
}

function PropertiesRail({
  projectId,
  requirement,
  me,
}: {
  projectId: string;
  requirement: RequirementListItemDto;
  me: UserSummaryDto | null;
}) {
  const t = useT();
  const text = t.requirementDetail.properties;
  const update = useUpdateRequirement();
  const priorityEnabled = useCloudFeature("requirement_priority");
  return (
    <aside className="hidden w-[280px] shrink-0 flex-col gap-6 lg:flex" aria-label={text.label}>
      <dl className="m-0 grid grid-cols-[64px_minmax(0,1fr)] items-center gap-x-3 gap-y-3 text-small">
        <dt className="text-subtle-foreground">{text.status}</dt>
        <dd className="m-0 -ml-2">
          <StatusMenu
            status={requirement.status}
            pending={update.isPending && update.variables?.patch.status !== undefined}
            onChange={(status) => update.mutate({ requirement, patch: { status } })}
          />
        </dd>
        {priorityEnabled ? (
          <>
            <dt className="text-subtle-foreground">{text.priority}</dt>
            <dd className="m-0 -ml-2">
              <PriorityMenu
                priority={requirement.priority ?? null}
                pending={update.isPending && update.variables?.patch.priority !== undefined}
                onChange={(priority) => update.mutate({ requirement, patch: { priority } })}
              />
            </dd>
          </>
        ) : null}
        <dt className="text-subtle-foreground">{text.assignee}</dt>
        <dd className="m-0">
          <AssigneeMenu
            projectId={requirement.projectId}
            assignee={requirement.assignee}
            currentUserId={me?.id ?? null}
            onChange={(assignee) => update.mutate({ requirement, patch: { assigneeId: assignee?.id ?? null }, assignee })}
          >
            <button
              type="button"
              className="-mx-2 inline-flex h-7 items-center gap-1.5 rounded-sm px-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
              aria-label={text.assigneeButton(requirement.assignee?.displayName ?? text.unassigned)}
            >
              <UserAvatar user={requirement.assignee} />
              <span className={cn(requirement.assignee === null && "text-subtle-foreground")}>
                {requirement.assignee?.displayName ?? text.unassigned}
              </span>
              <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
            </button>
          </AssigneeMenu>
        </dd>
        <dt className="text-subtle-foreground">{text.number}</dt>
        <dd className="m-0 font-mono text-caption">{requirementCode(requirement.number)}</dd>
        <dt className="text-subtle-foreground">{text.created}</dt>
        <dd className="m-0">
          {requirement.createdBy.displayName} ·{" "}
          <time title={formatDateTime(requirement.createdAt)}>{formatRelativeTime(requirement.createdAt)}</time>
        </dd>
        <dt className="text-subtle-foreground">{text.updated}</dt>
        <dd className="m-0">
          {requirement.updatedBy.displayName} ·{" "}
          <time title={formatDateTime(requirement.updatedAt)}>{formatRelativeTime(requirement.updatedAt)}</time>
        </dd>
      </dl>
      <LocalDirectory projectId={projectId} />
      {/* 知识库里这条需求的文档（K4，KB5）：按编号在本机对上，只读；交付收尾在会话里。 */}
      <RelatedDocs projectId={projectId} requirementKey={requirement.number > 0 ? requirementCode(requirement.number) : null} headingLevel={2} />
      <section className="flex flex-col gap-2">
        <h2 className="m-0 flex items-center gap-2 text-small font-semibold">
          {t.requirementDetail.localSessions.heading}
          {requirement.localSessionCount > 0 ? (
            <span className="font-normal text-subtle-foreground">{requirement.localSessionCount}</span>
          ) : null}
        </h2>
        <LocalSessions projectId={projectId} requirementId={requirement.id} />
      </section>
      <AiCollabSection target={{ kind: "requirement", requirementId: requirement.id }} />
    </aside>
  );
}

export function LocalDirectory({ projectId }: { projectId: string }) {
  const t = useT();
  const text = t.requirementDetail.localFolder;
  const mappings = useQuery({
    queryKey: requirementKeys.mappings,
    queryFn: () => api.listRequirementsMappings(),
    staleTime: 60_000,
  });
  const mapping = mappings.data?.items.find((item) => item.remoteProjectId === projectId);
  const inspection = useQuery({
    queryKey: ["local-dir-inspect", mapping?.rootPath ?? ""],
    queryFn: ({ signal }) => api.inspectLocalDir(mapping?.rootPath ?? "", { signal }),
    enabled: mapping !== undefined,
    staleTime: 30_000,
    retry: false,
  });
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-small font-semibold">{text.heading}</h2>
      {mappings.isPending ? <Skeleton className="h-9 w-full" /> : null}
      {mappings.isSuccess && mapping === undefined ? (
        <p className="m-0 text-caption text-subtle-foreground">
          {text.notLinked}
        </p>
      ) : null}
      {mapping === undefined ? null : (
        <div className="flex flex-col gap-1 rounded-md bg-muted px-2.5 py-2">
          <span className="flex items-center gap-1.5 font-mono text-caption text-foreground" title={mapping.rootPath}>
            <FolderGit2Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
            <span className="truncate">{shortenHome(mapping.rootPath)}</span>
          </span>
          <span className="text-caption text-subtle-foreground">{describeInspection(inspection.data, t)}</span>
        </div>
      )}
    </section>
  );
}

function describeInspection(
  inspection: Awaited<ReturnType<typeof api.inspectLocalDir>> | undefined,
  t: Messages,
): string {
  const text = t.requirementDetail.localFolder;
  if (inspection === undefined) return text.checking;
  if (!inspection.exists) return text.missing;
  if (!inspection.readable || !inspection.writable) return text.noAccess;
  if (!inspection.isGitRepo) return text.notGitRepo;
  return inspection.branch === null ? text.gitRepo : text.branch(inspection.branch);
}

function shortenHome(path: string): string {
  const match = /^\/(?:Users|home)\/[^/]+/.exec(path);
  return match === null ? path : `~${path.slice(match[0].length)}`;
}

function DetailSkeleton() {
  const text = useT().requirementDetail.page;
  return (
    <div className="flex min-w-0 flex-1 flex-col" aria-busy="true" aria-label={text.loading}>
      <div className="flex h-[52px] items-center border-b border-border px-5">
        <Skeleton className="h-4 w-32" />
      </div>
      <div className="mx-auto flex w-full max-w-[1120px] gap-10 px-8 py-6">
        <div className="flex flex-1 flex-col gap-4">
          <Skeleton className="h-8 w-3/5" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-32 w-full" />
        </div>
        <div className="hidden w-[280px] flex-col gap-3 lg:flex">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      </div>
    </div>
  );
}
