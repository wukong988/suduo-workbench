import type { LarkRecordDto, SessionContextDto, SessionExternalItemDto } from "@suduo/client-contracts";
import { formatExternalItemNumber } from "@suduo/cloud-contracts";
import { DownloadIcon, ExternalLinkIcon, FileTextIcon, PaperclipIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, type RequirementDetailItemDto, type RequirementsAttachmentDto } from "../api/client.js";
import { classifyFailure } from "../feedback/classify.js";
import { RegionError } from "../feedback/components/index.js";
import {
  formatBytes,
  inlineUrl,
  newestFirst,
  previewKind,
  requirementCode,
} from "../features/requirements/format.js";
import { formatDateTime, formatRelativeTime } from "../ui/format.js";
import { requirementStatusLabel } from "../ui/requirement-status.js";
import { useT } from "../i18n/provider.js";
import { LarkComments } from "../features/lark/board/LarkComments.js";

/** 外壳（会话列表）知道的关联需求。 */
export interface LinkedRequirement {
  id: string;
  number: number | null;
  title: string | null;
}

/** 会话上下文的三态（需求 R2：查不到 ≠ 没有）。 */
export type SessionContextState =
  | { status: "loading" }
  | { status: "ready"; value: SessionContextDto }
  | { status: "error"; message: string };

type Remote<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "error"; message: string };

/** Lark 行的详情页地址（需求看板接入 Lark X4）：带上这一行所在的表（换表后旧表的行照样打得开）。 */
export function larkRecordHref(remoteProjectId: string, item: Pick<SessionExternalItemDto, "recordId" | "baseToken" | "tableId">): string {
  const query = new URLSearchParams({ base: item.baseToken, table: item.tableId });
  return `/p/${encodeURIComponent(remoteProjectId)}/requirements/lark/${encodeURIComponent(item.recordId)}?${query.toString()}`;
}

/** 需求详情页地址：`/p/<远程项目>/requirements/<编号>`；没有编号时用需求 ID（路由同样认）。 */
export function requirementPageHref(context: SessionContextDto): string | null {
  const requirement = context.requirement;
  if (requirement === null || context.remoteProjectId === null) return null;
  const ref = requirement.number ?? requirement.remoteRequirementId;
  return `/p/${encodeURIComponent(context.remoteProjectId)}/requirements/${encodeURIComponent(String(ref))}`;
}

/**
 * 会话右栏「需求」标签：关联需求的概要——编号、标题、状态、开工时与现在的版本、附件，以及去需求页的入口。
 * 数据来自会话上下文接口 + 需求详情 / 附件接口；任何一项查不到都说「查不到：原因」并给重试，不显示成「没有」。
 * 评论等完整内容在需求页；模型在会话里用 suduo 工具按需查看（ADR-0008）。
 */
export function RequirementMaterials({
  context,
  onRetryContext,
  onNavigate,
}: {
  context: SessionContextState;
  onRetryContext(): void;
  /** 站内跳转（会话画布不依赖路由上下文）。 */
  onNavigate(path: string): void;
}) {
  const t = useT();
  const text = t.workbench.requirement;
  if (context.status === "loading") {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center" data-testid="requirement-materials" data-state="loading">
        <FileTextIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
        <p className="m-0 text-small text-muted-foreground">{text.loading}</p>
      </div>
    );
  }
  if (context.status === "error") {
    return (
      <div data-testid="requirement-materials" data-state="error">
        <RegionError kind="runtime_failed" message={text.loadFailed(context.message)} onRetry={onRetryContext} />
      </div>
    );
  }
  const value = context.value;
  if (value.kind === "external" && value.externalItem != null && value.remoteProjectId !== null) {
    return <ExternalItemSummary key={value.externalItem.externalItemId} remoteProjectId={value.remoteProjectId} item={value.externalItem} onNavigate={onNavigate} />;
  }
  if (value.requirement === null) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center" data-testid="requirement-materials" data-state="ready" data-linked="false">
        <FileTextIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
        <p className="m-0 text-small text-muted-foreground">
          {value.kind === "project" ? text.projectSession : text.notLinked}
        </p>
      </div>
    );
  }
  return <RequirementSummary key={value.requirement.remoteRequirementId} context={value} onNavigate={onNavigate} />;
}

function RequirementSummary({ context, onNavigate }: { context: SessionContextDto; onNavigate(path: string): void }) {
  const t = useT();
  const text = t.workbench.requirement;
  const linked = context.requirement;
  const requirementId = linked?.remoteRequirementId ?? "";
  const [detail, retryDetail] = useRemote<RequirementDetailItemDto>(requirementId, () => api.getRequirement(requirementId));
  // 最新在前，与需求页附件区一致。
  const [attachments, retryAttachments] = useRemote<RequirementsAttachmentDto[]>(requirementId, async () =>
    newestFirst((await api.listRequirementAttachments(requirementId)).items),
  );
  if (linked === null) return null;

  const current = detail.status === "ready" ? detail.value : null;
  const number = current?.number ?? linked.number;
  const title = current?.title ?? linked.title;
  const href = requirementPageHref(context);

  return (
    <div className="flex flex-col gap-5" data-testid="requirement-materials" data-state="ready" data-linked="true">
      <section className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="shrink-0 font-mono text-caption text-subtle-foreground">{requirementCode(number)}</span>
          {current === null ? null : (
            <Badge variant="neutral" data-testid="requirement-material-status">{requirementStatusLabel(current.status)}</Badge>
          )}
        </div>
        <h3 className="m-0 text-body font-semibold text-foreground" data-testid="requirement-material-title">
          {title ?? (detail.status === "loading" ? text.titleLoading : text.titleFallback)}
        </h3>
        <p className="m-0 text-caption text-subtle-foreground" data-testid="requirement-material-version">
          {text.startVersion(linked.startVersion)}
          {current !== null
            ? text.currentVersion(current.version)
            : detail.status === "loading"
              ? text.currentVersionLoading
              : text.currentVersionUnavailable}
          {current !== null && current.version !== linked.startVersion ? <span className="text-warning">{text.changedSinceStart}</span> : null}
        </p>
        {detail.status === "error" ? (
          <Unavailable message={text.detailFailed(detail.message)} onRetry={retryDetail} part="detail" />
        ) : null}
        {href === null ? null : (
          <a
            href={href}
            className="inline-flex w-fit items-center gap-1 rounded-xs text-small text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="requirement-material-open"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onNavigate(href);
            }}
          >
            {text.openPage}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </a>
        )}
      </section>

      <section className="flex flex-col gap-1.5" aria-labelledby="rm-attachments">
        <h4 id="rm-attachments" className="m-0 text-small font-semibold text-foreground">
          {text.attachments}{attachments.status === "ready" ? <span className="ml-1.5 font-normal text-subtle-foreground">{attachments.value.length}</span> : null}
        </h4>
        {attachments.status === "loading" ? <p className="m-0 text-small text-subtle-foreground">{text.attachmentsLoading}</p> : null}
        {attachments.status === "error" ? (
          <Unavailable message={text.attachmentsFailed(attachments.message)} onRetry={retryAttachments} part="attachments" />
        ) : null}
        {attachments.status === "ready" && attachments.value.length === 0 ? (
          <p className="m-0 text-small text-subtle-foreground">{text.noAttachments}</p>
        ) : null}
        {attachments.status === "ready" && attachments.value.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {attachments.value.map((attachment, index) => (
              <AttachmentRow key={attachment.id} attachment={attachment} index={index} />
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}

/**
 * 从 Lark 行开的会话（X4）：右栏「需求」标签显示这一行——短代号与 Lark 标记、分列、标题、优先级与负责人，「打开这一行」（站内详情）
 * 与「在 Lark 打开」。以本人身份实时读；读不到时说明原因，显示开会话时记下的标题，可以重试（R2：查不到 ≠ 没有）。
 * 项目已断开 Lark 看板时注明「这个项目已不再接 Lark 看板」，这一行来自换表前的旧表时注明「来自之前接的表」（需求 4.11；X7 复核 M5）。
 * 看板配置在团队服务器上，没登录 Lark 也查得到；查不到就不说。
 */
function ExternalItemSummary({ remoteProjectId, item, onNavigate }: { remoteProjectId: string; item: SessionExternalItemDto; onNavigate(path: string): void }) {
  const t = useT();
  const text = t.larkBoard.session.materials;
  const key = `${item.baseToken}/${item.tableId}/${item.recordId}`;
  const [record, retry] = useRemote<LarkRecordDto>(key, () => api.larkRecord(remoteProjectId, item.recordId, { baseToken: item.baseToken, tableId: item.tableId }));
  const [config, retryConfig] = useRemote(remoteProjectId, () => api.externalBoard(remoteProjectId));
  const current = record.status === "ready" ? record.value : null;
  const board = config.status === "ready" ? config.value.board : undefined;
  const disconnected = board === null;
  const oldTable = board != null && (board.baseToken !== item.baseToken || board.tableId !== item.tableId);
  const code = current?.externalItem != null ? formatExternalItemNumber(current.externalItem.source, current.externalItem.number) : item.number === null ? null : formatExternalItemNumber("lark", item.number);
  const title = current?.title.trim() ? current.title : (item.title ?? t.larkBoard.session.untitled);
  const href = larkRecordHref(remoteProjectId, item);
  return (
    <div className="flex flex-col gap-5" data-testid="requirement-materials" data-state="ready" data-linked="true" data-source="lark">
      <section className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          {code === null ? null : <span className="shrink-0 font-mono text-caption text-subtle-foreground" data-testid="lark-material-code">{code}</span>}
          <Badge variant="outline" data-testid="lark-material-mark">{t.larkBoard.session.mark}</Badge>
          {current?.column == null ? null : <Badge variant="neutral">{current.column.name}</Badge>}
        </div>
        <h3 className="m-0 text-body font-semibold text-foreground" data-testid="requirement-material-title">{title}</h3>
        {current === null ? null : (
          <p className="m-0 text-caption text-subtle-foreground">
            {[current.priority?.name ?? null, current.assignee.length === 0 ? null : current.assignee.join(t.lark.listSeparator)].filter((part) => part !== null).join(" · ") ||
              text.fromLark}
          </p>
        )}
        {disconnected || oldTable ? (
          <p className="m-0 text-caption text-muted-foreground" role="note" data-testid="lark-material-board-note" data-state={disconnected ? "disconnected" : "old-table"}>
            {disconnected ? text.boardDisconnected : text.oldTable}
          </p>
        ) : null}
        {record.status === "loading" ? <p className="m-0 text-caption text-subtle-foreground">{text.loading}</p> : null}
        {record.status === "error" ? (
          <Unavailable
            message={text.unreadable(record.message)}
            onRetry={() => {
              retry();
              // 看板配置也重查一次（这期间可能有人断开或接回了看板）。
              retryConfig();
            }}
            part="lark-record"
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={href}
            className="inline-flex w-fit items-center gap-1 rounded-xs text-small text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="requirement-material-open"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onNavigate(href);
            }}
          >
            {text.openDetail}
          </a>
          {current?.sharedUrl == null ? null : (
            <a
              href={current.sharedUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex w-fit items-center gap-1 rounded-xs text-small text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="lark-material-open-in-lark"
            >
              {text.openInLark}
              <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
            </a>
          )}
        </div>
      </section>
      {current === null || current.sections.length === 0 ? null : (
        <section className="flex flex-col gap-3">
          {current.sections.map((section) => (
            <div key={section.fieldId} className="flex flex-col gap-1">
              <h4 className="m-0 text-small font-semibold text-foreground">{section.name}</h4>
              <p className="m-0 line-clamp-6 text-small whitespace-pre-wrap text-muted-foreground">{section.text}</p>
            </div>
          ))}
        </section>
      )}
      {/* 这一行的 Lark 评论（Lark 行评论需求 4.3）：最近 3 条未解决的，「查看全部」去行详情页。读到这一行之后才显示（没登录时上面已说明）。 */}
      {current === null ? null : (
        <LarkComments
          projectId={remoteProjectId}
          recordId={item.recordId}
          baseToken={item.baseToken}
          tableId={item.tableId}
          openUrl={current.sharedUrl}
          limit={3}
          onShowAll={() => onNavigate(href)}
        />
      )}
    </div>
  );
}

/** 附件一行：能在线看的（图片、PDF、文本）点名字在新标签页打开，其余点名字下载；右侧固定一个下载按钮。 */
function AttachmentRow({ attachment, index }: { attachment: RequirementsAttachmentDto; index: number }) {
  const t = useT();
  const text = t.workbench.requirement;
  const downloadUrl = api.requirementAttachmentDownloadUrl(attachment.id);
  const previewable = previewKind(attachment.fileName) !== null;
  const meta = [formatBytes(attachment.sizeBytes), attachment.uploadedBy.displayName, formatRelativeTime(attachment.createdAt)]
    .filter((part) => part !== "")
    .join(" · ");
  return (
    <li
      className="flex min-h-9 items-center gap-2 rounded-sm border border-border px-2.5 py-1.5"
      data-testid="requirement-material-attachment"
      data-index={index}
    >
      <PaperclipIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <a
          className="truncate text-small text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          href={previewable ? inlineUrl(downloadUrl) : downloadUrl}
          {...(previewable ? { target: "_blank", rel: "noreferrer" } : { download: attachment.fileName })}
          title={previewable ? text.viewInNewTab(attachment.fileName) : text.download(attachment.fileName)}
        >
          {attachment.fileName}
        </a>
        <span className="truncate text-caption text-subtle-foreground" title={formatDateTime(attachment.createdAt)}>{meta}</span>
      </span>
      <Button asChild size="icon-sm" variant="ghost">
        <a href={downloadUrl} download={attachment.fileName} aria-label={text.download(attachment.fileName)}>
          <DownloadIcon />
        </a>
      </Button>
    </li>
  );
}

function Unavailable({ message, onRetry, part }: { message: ReactNode; onRetry(): void; part: string }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 rounded-sm bg-danger-soft px-2.5 py-1.5 text-small text-foreground" role="alert" data-testid="requirement-material-error" data-part={part}>
      <span className="min-w-0 flex-1">{message}</span>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        <RotateCwIcon />
        {t.workbench.requirement.retry}
      </Button>
    </div>
  );
}

/** 按 key 读一次远程数据；key 变了重读，retry 再读一次。失败保留原因（不当成空）。 */
function useRemote<T>(key: string, load: () => Promise<T>): [Remote<T>, () => void] {
  const [state, setState] = useState<Remote<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    loadRef.current()
      .then((value) => {
        if (!cancelled) setState({ status: "ready", value });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setState({ status: "error", message: classifyFailure(cause).message });
      });
    return () => {
      cancelled = true;
    };
  }, [key, attempt]);
  return [state, () => setAttempt((value) => value + 1)];
}
