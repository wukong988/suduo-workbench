import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { FileContentDto, SystemOpenTarget } from "@suduo/client-contracts";
import { api, type WorkspaceDiff } from "../api/client.js";
import { isRemote } from "../app/remote.js";
import { computeDiff } from "../ui/diff.js";
import { Markdown } from "../ui/markdown.js";
import { isLocalPath } from "../ui/markdown-links.js";
import { useLayoutTier } from "../ui/layout-tier.js";
import { MonacoView } from "./MonacoView.js";
import { MobileDiffView } from "./MobileDiffView.js";
import { MobileCodeView } from "./MobileCodeView.js";
import { truncateMiddlePath } from "./ChangesPanel.js";
import { formatBytes } from "../ui/format.js";
import { ArrowLeftIcon, ChevronLeftIcon, DownloadIcon, ExternalLinkIcon, FileIcon, WrapTextIcon } from "lucide-react";
import { DiffStat } from "../features/sessions/stream/TurnView.js";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { OpenMenu } from "./OpenMenu.js";
import { CsvPreview, SheetPreview } from "./TablePreview.js";
import { useT } from "../i18n/provider.js";

export type DrawerState =
  | { mode: "diff"; diff: WorkspaceDiff }
  /** line：从回答里的文件链接打开时要定位的行（从 1 开始）；Markdown 渲染预览忽略它。 */
  | { mode: "preview"; content: FileContentDto; line?: number | null }
  | { mode: "fallback"; path: string; message: string }
  /** 还没写到磁盘的改动（例如等你确认的文件修改）：直接显示 Codex 给的统一 diff。 */
  | { mode: "patch"; path: string; diff: string; label: string };

/** 超过该体量不再做 markdown 渲染（元素爆炸会卡主线程），退回纯文本。 */
const MARKDOWN_RENDER_CAP = 300_000;
/** 页面内文本展示上限；再大靠系统应用打开。 */
const TEXT_RENDER_CAP = 2_000_000;

/** 生成同源 raw 地址（可选下载）；会话附件始终落在主项目根目录，不带 sessionId。 */
function rawUrlFor(projectId: string, path: string, sessionId: string | undefined, download = false): string {
  const options = download ? { download: true } : undefined;
  if (isLocalPath(path)) return api.localFileRawUrl(path, options);
  const scope = path.startsWith(".suduo/attachments/") ? undefined : sessionId;
  return api.fileRawUrl(projectId, path, scope, options);
}

/**
 * 检查面板里的文件查看器：diff、文件预览、无法预览时的说明。头部「返回」回到面板标签页（也可按 Esc）。
 * 项目外的文件（会话回答里生成文件与项目外路径可点击）只读：「打开方式」只有文件管理器（R3）。
 */
export function Drawer({
  state,
  projectId,
  sessionId,
  workRoot,
  targets,
  backLabel,
  onClose,
  onSystemOpen,
}: {
  state: DrawerState;
  projectId: string;
  sessionId?: string;
  workRoot?: string;
  targets: SystemOpenTarget[];
  /** 手机档返回按钮旁的上一级标签名（如「改动」「文件」）；不传时按模式取默认标签名。 */
  backLabel?: string;
  onClose(): void;
  onSystemOpen(path: string, mode: SystemOpenTarget): void;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // 输入框里的 Esc 另有用途（如输入框为空时停止这一轮），不抢。
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"]') !== null) return;
      // 已处理：不让同一次 Esc 再被审批坞当成「拒绝」。
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  const local = (state.mode === "preview" && isLocalPath(state.content.path)) || (state.mode === "fallback" && isLocalPath(state.path));
  const viewTargets: SystemOpenTarget[] = local ? ["reveal"] : targets;

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={t.workbench.viewer.label}>
      {state.mode === "diff" ? (
        <DiffView
          diff={state.diff}
          targets={targets}
          phone={phone}
          backLabel={backLabel}
          onClose={onClose}
          onSystemOpen={onSystemOpen}
        />
      ) : state.mode === "patch" ? (
        <PatchView
          path={state.path}
          diff={state.diff}
          label={state.label}
          phone={phone}
          backLabel={backLabel}
          onClose={onClose}
        />
      ) : state.mode === "preview" ? (
        <PreviewView
          content={state.content}
          line={state.line ?? null}
          projectId={projectId}
          sessionId={sessionId}
          workRoot={workRoot}
          targets={viewTargets}
          phone={phone}
          backLabel={backLabel}
          onClose={onClose}
          onSystemOpen={onSystemOpen}
        />
      ) : (
        <FallbackView
          path={state.path}
          message={state.message}
          projectId={projectId}
          sessionId={sessionId}
          targets={viewTargets}
          phone={phone}
          backLabel={backLabel}
          onClose={onClose}
          onSystemOpen={onSystemOpen}
        />
      )}
    </section>
  );
}

/** 手机档全屏查看器顶栏：返回标签 + 文件名 / 中间省略路径 + 右侧操作（原型 13）。 */
function MobileViewerHead({
  backLabel,
  path,
  rightAction,
  onClose,
}: {
  backLabel: string;
  path: string;
  rightAction?: ReactNode;
  onClose(): void;
}) {
  const t = useT();
  const shortName = path.split("/").pop() || path;
  return (
    <header className="shrink-0 border-b border-border bg-card pt-(--safe-top)">
      <div className="flex h-12 items-center gap-1 px-2 [@media(max-height:480px)]:h-10">
        <button
          type="button"
          onClick={onClose}
          data-testid="mobile-viewer-back"
          aria-label={t.workbench.viewer.back}
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center gap-0.5 rounded-sm pr-1.5 pl-0.5 text-body font-medium text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeftIcon className="size-5 shrink-0" aria-hidden="true" />
          <span className="max-w-16 truncate">{backLabel}</span>
        </button>
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <span className="truncate text-section leading-tight font-semibold text-foreground" title={path}>
            {shortName}
          </span>
          <span className="truncate font-mono text-caption leading-tight text-subtle-foreground" title={path}>
            {truncateMiddlePath(path, 32)}
          </span>
        </div>
        {rightAction === undefined ? null : <div className="flex shrink-0 items-center">{rightAction}</div>}
      </div>
    </header>
  );
}

/** 手机档顶栏自动换行切换按钮（44×44 热区 + 32px 紧凑线条胶囊，原型 13）。 */
function MobileWrapToggle({
  wrap,
  onToggle,
  testId,
}: {
  wrap: boolean;
  onToggle(): void;
  testId: "diff" | "code";
}) {
  const mobile = useT().conversation.runtime.mobileViewer;
  const face = (
    <span
      className={cn(
        "inline-flex h-8 items-center gap-1 rounded-sm border px-2.5 text-caption font-medium transition-colors",
        wrap
          ? "border-primary bg-primary-soft text-primary-text"
          : "border-border bg-card text-foreground",
      )}
    >
      <WrapTextIcon className="size-3.5" aria-hidden="true" />
      <span>{wrap ? mobile.wrapOn : mobile.wrapOff}</span>
    </span>
  );
  if (testId === "diff") {
    return (
      <button
        type="button"
        onClick={onToggle}
        aria-label={mobile.toggleWrap}
        aria-pressed={wrap}
        data-testid="mobile-diff-wrap-toggle"
        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {face}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={mobile.toggleWrap}
      aria-pressed={wrap}
      data-testid="mobile-code-wrap-toggle"
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {face}
    </button>
  );
}

/** 手机档预览页底部固定「下载」栏。 */
function MobileDownloadBar({
  downloadUrl,
  meta,
}: {
  downloadUrl: string;
  meta?: string;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-card px-3 pt-2 pb-[max(8px,var(--safe-bottom))]">
      <span className="min-w-0 flex-1 truncate font-mono text-caption text-subtle-foreground">
        {meta ?? ""}
      </span>
      <Button asChild variant="secondary" className="min-h-11 shrink-0 px-4 text-body">
        <a href={downloadUrl} download data-testid="drawer-download">
          <DownloadIcon />
          {t.workbench.viewer.download}
        </a>
      </Button>
    </div>
  );
}

function ViewerHead({
  badge,
  path,
  stat,
  actions,
  onClose,
}: {
  badge: string;
  path: string;
  stat?: ReactNode;
  actions?: ReactNode;
  onClose(): void;
}) {
  const t = useT();
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-2 pl-2">
      <Button size="icon-sm" variant="ghost" aria-label={t.workbench.viewer.back} title={t.workbench.viewer.backTitle} onClick={onClose}>
        <ArrowLeftIcon />
      </Button>
      <span className="shrink-0 rounded-xs bg-muted px-1.5 text-caption text-muted-foreground">{badge}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground" title={path} dir="rtl">
        <bdi>{path}</bdi>
      </span>
      {stat}
      {actions}
    </header>
  );
}

function DiffView({
  diff,
  targets,
  phone,
  backLabel,
  onClose,
  onSystemOpen,
}: {
  diff: WorkspaceDiff;
  targets: SystemOpenTarget[];
  phone: boolean;
  backLabel: string | undefined;
  onClose(): void;
  onSystemOpen(path: string, mode: SystemOpenTarget): void;
}) {
  const t = useT();
  const [wrap, setWrap] = useState(true);
  const result = useMemo(() => (phone ? null : computeDiff(diff.before, diff.after)), [phone, diff.before, diff.after]);
  if (phone) {
    return (
      <>
        <MobileViewerHead
          backLabel={backLabel ?? t.workbench.inspector.tabs.changes}
          path={diff.path}
          rightAction={<MobileWrapToggle wrap={wrap} onToggle={() => setWrap((value) => !value)} testId="diff" />}
          onClose={onClose}
        />
        <div className="flex min-h-0 flex-1 flex-col" data-testid="diff-view">
          <MobileDiffView
            mode="diff"
            original={diff.before}
            modified={diff.after}
            path={diff.path}
            {...(diff.truncated === undefined ? {} : { truncated: diff.truncated })}
            wrap={wrap}
            onWrapChange={setWrap}
          />
        </div>
      </>
    );
  }
  return (
    <>
      <ViewerHead
        badge={t.workbench.changes.kind[diff.kind]}
        path={diff.path}
        stat={result !== null && result.mode === "unified" ? <DiffStat additions={result.adds} deletions={result.dels} /> : undefined}
        actions={diff.kind === "deleted" ? undefined : <OpenMenu path={diff.path} targets={targets} onOpen={onSystemOpen} />}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col" data-testid="diff-view">
        <MonacoView mode="diff" original={diff.before} modified={diff.after} path={diff.path} />
        {diff.truncated ? <p className="m-0 px-3 py-2 text-caption text-subtle-foreground">{t.workbench.viewer.diffSummaryOnly}</p> : null}
      </div>
    </>
  );
}

function PatchView({
  path,
  diff,
  label,
  phone,
  backLabel,
  onClose,
}: {
  path: string;
  diff: string;
  label: string;
  phone: boolean;
  backLabel: string | undefined;
  onClose(): void;
}) {
  const t = useT();
  const [wrap, setWrap] = useState(true);
  if (phone) {
    return (
      <>
        <MobileViewerHead
          backLabel={backLabel ?? t.workbench.inspector.tabs.changes}
          path={path}
          rightAction={<MobileWrapToggle wrap={wrap} onToggle={() => setWrap((value) => !value)} testId="diff" />}
          onClose={onClose}
        />
        <div className="flex min-h-0 flex-1 flex-col" data-testid="patch-view">
          <MobileDiffView mode="patch" patch={diff} path={path} wrap={wrap} onWrapChange={setWrap} />
        </div>
      </>
    );
  }
  const lines = diff.split("\n");
  return (
    <>
      <ViewerHead badge={label} path={path} onClose={onClose} />
      <div className="min-h-0 flex-1 overflow-auto bg-card" data-testid="patch-view">
        {diff.trim() === "" ? (
          <p className="m-0 p-4 text-small text-subtle-foreground">{t.workbench.viewer.noPatch}</p>
        ) : (
          <pre className="m-0 py-2 font-mono text-caption leading-[18px]">
            {lines.map((line, index) => (
              <div
                key={index}
                className={cn(
                  "px-3 whitespace-pre-wrap break-all",
                  line.startsWith("+") && !line.startsWith("+++")
                    ? "bg-diff-add-bg text-diff-add-fg"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "bg-diff-del-bg text-diff-del-fg"
                      : line.startsWith("@@")
                        ? "text-subtle-foreground"
                        : "text-foreground",
                )}
              >
                {line === "" ? " " : line}
              </div>
            ))}
          </pre>
        )}
      </div>
    </>
  );
}

function PreviewView({
  content,
  line,
  projectId,
  sessionId,
  workRoot,
  targets,
  phone,
  backLabel,
  onClose,
  onSystemOpen,
}: {
  content: FileContentDto;
  line: number | null;
  projectId: string;
  sessionId: string | undefined;
  workRoot: string | undefined;
  targets: SystemOpenTarget[];
  phone: boolean;
  backLabel: string | undefined;
  onClose(): void;
  onSystemOpen(path: string, mode: SystemOpenTarget): void;
}) {
  const t = useT();
  const [wrap, setWrap] = useState(true);
  const downloadUrl = rawUrlFor(projectId, content.path, sessionId, true);
  const isCodeText =
    content.type === "text" &&
    content.mediaType !== "text/csv" &&
    !(content.mediaType === "text/markdown" && content.text.length <= MARKDOWN_RENDER_CAP);

  if (phone) {
    return (
      <>
        <MobileViewerHead
          backLabel={backLabel ?? t.workbench.inspector.tabs.files}
          path={content.path}
          rightAction={
            isCodeText ? (
              <MobileWrapToggle wrap={wrap} onToggle={() => setWrap((value) => !value)} testId="code" />
            ) : undefined
          }
          onClose={onClose}
        />
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            isCodeText ? "overflow-hidden bg-code-bg" : "overflow-auto bg-card p-3.5",
          )}
          data-testid="file-preview"
        >
          <PreviewBody
            content={content}
            line={line}
            projectId={projectId}
            sessionId={sessionId}
            workRoot={workRoot}
            downloadUrl={downloadUrl}
            targets={targets}
            phone
            wrap={wrap}
            onWrapChange={setWrap}
            onSystemOpen={onSystemOpen}
          />
        </div>
        <MobileDownloadBar downloadUrl={downloadUrl} meta={formatBytes(content.size)} />
      </>
    );
  }

  return (
    <>
      <ViewerHead
        badge={t.workbench.viewer.preview}
        path={content.path}
        stat={<span className="shrink-0 text-caption text-subtle-foreground">{formatBytes(content.size)}</span>}
        actions={
          <div className="flex shrink-0 items-center gap-1">
            <Button asChild size="sm" variant="ghost">
              <a href={downloadUrl} download data-testid="drawer-download">
                <DownloadIcon />
                {t.workbench.viewer.download}
              </a>
            </Button>
            <OpenMenu path={content.path} targets={targets} onOpen={onSystemOpen} />
          </div>
        }
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3" data-testid="file-preview">
        <PreviewBody
          content={content}
          line={line}
          projectId={projectId}
          sessionId={sessionId}
          workRoot={workRoot}
          downloadUrl={downloadUrl}
          targets={targets}
          phone={false}
          onSystemOpen={onSystemOpen}
        />
      </div>
    </>
  );
}

function PreviewBody({
  content,
  line,
  projectId,
  sessionId,
  workRoot,
  downloadUrl,
  targets,
  phone,
  wrap,
  onWrapChange,
  onSystemOpen,
}: {
  content: FileContentDto;
  line: number | null;
  projectId: string;
  sessionId: string | undefined;
  workRoot: string | undefined;
  downloadUrl: string;
  targets: SystemOpenTarget[];
  phone: boolean;
  wrap?: boolean;
  onWrapChange?: (wrap: boolean) => void;
  onSystemOpen(path: string, mode: SystemOpenTarget): void;
}) {
  const t = useT();
  if (content.type === "binary") {
    const rawUrl = rawUrlFor(projectId, content.path, sessionId);
    if (content.mediaType === "application/pdf") {
      // 浏览器原生 PDF 查看器，零依赖。远程（如 iPad Safari）iframe 常只显示首页，额外提供新标签页打开以便完整翻页。
      return (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          {isRemote() || phone ? (
            <div className="flex justify-end">
              <Button asChild size="sm" variant="secondary" className="max-md:min-h-11">
                <a href={rawUrl} target="_blank" rel="noopener" data-testid="drawer-pdf-open-tab">
                  <ExternalLinkIcon />
                  {t.workbench.viewer.openInNewTab}
                </a>
              </Button>
            </div>
          ) : null}
          <iframe className="h-full min-h-[480px] w-full flex-1 rounded-md border border-border" title={content.path} src={rawUrl} />
        </div>
      );
    }
    if (/\.(xlsx|xls)$/i.test(content.path)) {
      return <SheetPreview url={rawUrl} />;
    }
    return (
      <Unpreviewable
        title={t.workbench.viewer.unsupportedTitle}
        message={t.workbench.viewer.unsupportedHint}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button asChild size="sm" variant="secondary" className="max-md:min-h-11">
              <a href={downloadUrl} download data-testid="drawer-unpreviewable-download">
                <DownloadIcon />
                {t.workbench.viewer.download}
              </a>
            </Button>
            <OpenMenu path={content.path} targets={targets} onOpen={onSystemOpen} />
          </div>
        }
      />
    );
  }
  if (content.type === "image") {
    return <img className="max-w-full self-start rounded-md border border-border bg-muted" src={content.url} alt={content.path} />;
  }
  if (content.mediaType === "text/csv") {
    return (
      <>
        {content.truncated === true ? <Truncated>{t.workbench.viewer.csvTruncated}</Truncated> : null}
        <CsvPreview text={content.text} />
      </>
    );
  }
  const truncatedByServer = content.truncated === true;
  const overCap = content.text.length > TEXT_RENDER_CAP;
  const display = overCap ? content.text.slice(0, TEXT_RENDER_CAP) : content.text;
  const asMarkdown = content.mediaType === "text/markdown" && content.text.length <= MARKDOWN_RENDER_CAP;
  if (phone && !asMarkdown) {
    return (
      <>
        {truncatedByServer || overCap ? <Truncated>{t.workbench.viewer.textTruncated}</Truncated> : null}
        {content.mediaType === "text/markdown" ? <Truncated>{t.workbench.viewer.markdownAsText}</Truncated> : null}
        <MobileCodeView
          text={display}
          path={content.path}
          revealLine={line}
          {...(wrap === undefined || onWrapChange === undefined ? {} : { wrap, onWrapChange })}
        />
      </>
    );
  }
  return (
    <>
      {truncatedByServer || overCap ? <Truncated>{t.workbench.viewer.textTruncated}</Truncated> : null}
      {content.mediaType === "text/markdown" && !asMarkdown ? <Truncated>{t.workbench.viewer.markdownAsText}</Truncated> : null}
      {asMarkdown ? (
        <div className="text-body text-foreground">
          <Markdown
            text={display}
            projectId={projectId}
            {...(sessionId === undefined ? {} : { sessionId })}
            {...(workRoot === undefined ? {} : { workRoot })}
          />
        </div>
      ) : (
        <div className="flex min-h-[70vh] flex-1 overflow-hidden rounded-md border border-border">
          <MonacoView mode="read" text={display} path={content.path} revealLine={line} />
        </div>
      )}
    </>
  );
}

function Truncated({ children }: { children: ReactNode }) {
  return <p className="m-0 mb-2 rounded-md bg-warning-soft px-3 py-2 text-small text-foreground">{children}</p>;
}

function Unpreviewable({ title, message, action }: { title: string; message: string; action: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      <FileIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
      <p className="m-0 text-small font-medium text-foreground">{title}</p>
      <p className="m-0 text-caption text-subtle-foreground">{message}</p>
      <div className="mt-1">{action}</div>
    </div>
  );
}

function FallbackView({
  path,
  message,
  projectId,
  sessionId,
  targets,
  phone,
  backLabel,
  onClose,
  onSystemOpen,
}: {
  path: string;
  message: string;
  projectId: string;
  sessionId: string | undefined;
  targets: SystemOpenTarget[];
  phone: boolean;
  backLabel: string | undefined;
  onClose(): void;
  onSystemOpen(path: string, mode: SystemOpenTarget): void;
}) {
  const t = useT();
  const downloadUrl = rawUrlFor(projectId, path, sessionId, true);
  if (phone) {
    return (
      <>
        <MobileViewerHead backLabel={backLabel ?? t.workbench.viewer.file} path={path} onClose={onClose} />
        <div className="min-h-0 flex-1 overflow-auto bg-card">
          <Unpreviewable
            title={t.workbench.viewer.fallbackTitle}
            message={message}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button asChild size="sm" variant="secondary" className="max-md:min-h-11">
                  <a href={downloadUrl} download data-testid="drawer-fallback-download">
                    <DownloadIcon />
                    {t.workbench.viewer.download}
                  </a>
                </Button>
                <OpenMenu path={path} targets={targets} onOpen={onSystemOpen} />
              </div>
            }
          />
        </div>
        <MobileDownloadBar downloadUrl={downloadUrl} />
      </>
    );
  }
  return (
    <>
      <ViewerHead badge={t.workbench.viewer.file} path={path} onClose={onClose} />
      <div className="min-h-0 flex-1 overflow-auto">
        <Unpreviewable
          title={t.workbench.viewer.fallbackTitle}
          message={message}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button asChild size="sm" variant="secondary">
                <a href={downloadUrl} download data-testid="drawer-fallback-download">
                  <DownloadIcon />
                  {t.workbench.viewer.download}
                </a>
              </Button>
              <OpenMenu path={path} targets={targets} onOpen={onSystemOpen} />
            </div>
          }
        />
      </div>
    </>
  );
}
