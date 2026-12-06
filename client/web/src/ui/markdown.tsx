import { createContext, memo, useContext, useMemo, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { CheckIcon, CopyIcon } from "lucide-react";
import { api } from "../api/client.js";
import { MediaGallery, useMediaItems } from "../components/media-viewer/gallery.js";
import type { MediaItem } from "../components/media-viewer/model.js";
import { useT } from "../i18n/provider.js";
import { useFileExistence, type FileExistence } from "./file-existence.js";
import { MarkdownLinkContext, type MarkdownLinkHandlers } from "./markdown-link-context.js";
import {
  isLocalPath,
  markdownUrlTransform,
  pathTokenCandidates,
  resolveMarkdownImage,
  resolveMarkdownLink,
  resolvePathText,
} from "./markdown-links.js";
import { remarkMentions } from "./markdown-mentions.js";
import { remarkFilePaths } from "./markdown-paths.js";

interface MarkdownRenderContextValue {
  projectId: string | undefined;
  sessionId: string | undefined;
  workRoot: string;
  remote: boolean;
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  projectId: undefined,
  sessionId: undefined,
  workRoot: "",
  remote: false,
});

/**
 * markdown 渲染：react-markdown + GFM + rehype-highlight
 * （竞品实证的标准管道，替代早期自研子集渲染器）。
 * memo：流式期间仅 text 变化的消息重渲染。
 * skipHtml：原始 HTML（含 `<!-- … -->` 注释）不显示，也不执行。
 * 链接按 MarkdownLinkContext 处理：项目内文件交给文件面板（需求 4.6）。
 * 提供了文件存在确认时（会话页），行内代码与正文里的路径确认文件存在后也变成链接（会话回答里的文件路径可点击）；
 * 项目外的路径与目录确认存在后也可点（会话回答里生成文件与项目外路径可点击），没有确认时只显示文字。
 */
export const Markdown = memo(function Markdown({
  text,
  highlights,
  projectId,
  sessionId,
  workRoot,
  remote,
}: {
  text: string;
  /** 房间消息：要高亮的 @ 名字（不含 @）。调用方需保持数组引用稳定。 */
  highlights?: readonly string[];
  /** 项目 ID（未传时回退到 MarkdownLinkContext）。 */
  projectId?: string;
  /** 会话工作目录 ID（未传时回退到 MarkdownLinkContext）。 */
  sessionId?: string;
  /** 工作目录绝对路径（未传时回退到 MarkdownLinkContext.projectRoot）。 */
  workRoot?: string;
  /** 是否远程访问（未传时回退到 MarkdownLinkContext.remote）。 */
  remote?: boolean;
}) {
  const linkContext = useContext(MarkdownLinkContext);
  const { files } = linkContext;
  const detectPaths = files !== undefined;
  const resolvedProjectId = projectId ?? linkContext.projectId;
  const resolvedSessionId = sessionId ?? linkContext.sessionId;
  const resolvedWorkRoot = workRoot ?? linkContext.projectRoot ?? "";
  const resolvedRemote = remote ?? linkContext.remote ?? false;
  const renderContext = useMemo<MarkdownRenderContextValue>(
    () => ({
      projectId: resolvedProjectId,
      sessionId: resolvedSessionId,
      workRoot: resolvedWorkRoot,
      remote: resolvedRemote,
    }),
    [resolvedProjectId, resolvedSessionId, resolvedWorkRoot, resolvedRemote],
  );
  const remarkPlugins = useMemo(
    () => [
      remarkGfm,
      ...(highlights === undefined || highlights.length === 0 ? [] : [remarkMentions(highlights)]),
      ...(detectPaths ? [remarkFilePaths] : []),
    ],
    [highlights, detectPaths],
  );
  return (
    <MarkdownRenderContext.Provider value={renderContext}>
      {/* 同一段内容里的图片在文件查看器里左右切换（需求：文件查看器 R2）。 */}
      <MediaGallery>
      <div className="md">
        <ReactMarkdown
          skipHtml
          remarkPlugins={remarkPlugins}
          rehypePlugins={[rehypeHighlight]}
          urlTransform={markdownUrlTransform}
          components={{
            a: MarkdownLink,
            img: MarkdownImage,
            table: (props) => {
              const { node, ...rest } = props;
              void node;
              return (
                <div className="md-table-wrap">
                  <table {...rest} />
                </div>
              );
            },
            pre: PreBlock,
            code: CodeElement,
            span: SpanElement,
          }}
        >
          {text}
        </ReactMarkdown>
      </div>
      </MediaGallery>
    </MarkdownRenderContext.Provider>
  );
});

/** 站内地址：本机服务自己的接口与静态资源，图片原样显示。 */
function isSiteWebPath(src: string | undefined): boolean {
  return src !== undefined && /^\/(?:api|assets)\//.test(src);
}

function fileNameOf(path: string): string {
  const clean = path.split(/[?#]/, 1)[0] ?? path;
  return clean.split("/").at(-1) || path;
}

/** Markdown 图片：本机路径（项目内 / 项目外 / file://）映射到同源 raw 地址，点击用 ImageLightbox 打开。 */
function MarkdownImage(props: ComponentProps<"img"> & { node?: unknown }) {
  const { node, src, alt, ...rest } = props;
  void node;
  const t = useT();
  const { projectId, sessionId, workRoot } = useContext(MarkdownRenderContext);
  // 只在本机工作区里（会话回答、文件预览，带着项目）把本机路径换成 raw 地址；讨论、需求评论这类别人写的内容照原样，
  // 免得一打开页面就按别人写的路径去读这台电脑上的文件。站内地址（/api/、/assets/）本来就能显示，也不换。
  if (projectId === undefined || projectId === "" || isSiteWebPath(src)) {
    return <img {...rest} src={src} alt={alt ?? ""} />;
  }
  const target = resolveMarkdownImage(src, workRoot);
  if (target.kind === "blocked") {
    return alt ? <span className="text-muted-foreground">{alt}</span> : null;
  }

  let resolvedSrc: string;
  let downloadUrl: string;
  let downloadName: string;
  if (target.kind === "external") {
    resolvedSrc = target.src;
    downloadUrl = target.src;
    downloadName = fileNameOf(target.src);
  } else if (target.kind === "local") {
    resolvedSrc = api.localFileRawUrl(target.path);
    downloadUrl = api.localFileRawUrl(target.path, { download: true });
    downloadName = fileNameOf(target.path);
  } else {
    const scope = target.path.startsWith(".suduo/attachments/") ? undefined : sessionId;
    resolvedSrc = api.fileRawUrl(projectId, target.path, scope);
    downloadUrl = api.fileRawUrl(projectId, target.path, scope, { download: true });
    downloadName = fileNameOf(target.path);
  }

  const label = alt !== undefined && alt.trim() !== "" ? alt : downloadName;
  return (
    <ZoomableImage src={resolvedSrc} name={label} downloadUrl={downloadUrl} label={t.feedback.markdown.imageZoomHint(label)}>
      <img
        {...rest}
        src={resolvedSrc}
        alt={alt ?? ""}
        className="max-h-[420px] max-w-full rounded-md border border-border bg-muted object-contain"
      />
    </ZoomableImage>
  );
}

/** 可点开的 Markdown 图片：登记进本段内容的文件查看器范围。 */
function ZoomableImage({
  src,
  name,
  downloadUrl,
  label,
  children,
}: {
  src: string;
  name: string;
  downloadUrl: string;
  label: string;
  children: ReactNode;
}) {
  const items = useMemo<MediaItem[]>(() => [{ key: src, name, kind: "image", src, downloadUrl }], [src, name, downloadUrl]);
  const { anchorRef, open } = useMediaItems(items);
  return (
    <button
      ref={anchorRef}
      type="button"
      className="inline-block max-w-full cursor-zoom-in rounded-md border-0 bg-transparent p-0 align-middle outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={label}
      onClick={() => open(src)}
    >
      {children}
    </button>
  );
}

function MarkdownLink(props: ComponentProps<"a"> & { node?: unknown }) {
  const { node, href, children, ...rest } = props;
  void node;
  const { onOpenPath } = useContext(MarkdownLinkContext);
  const { workRoot, remote } = useContext(MarkdownRenderContext);
  const target = resolveMarkdownLink(href, workRoot);
  // 项目外的路径确认存在才变成链接；项目内的照旧直接可点，确认结果只用来分出目录。
  const existence = useFileExistence(target.kind === "file" && onOpenPath !== undefined ? target.path : null);
  if (target.kind === "external") {
    return <a {...rest} href={target.href} target="_blank" rel="noreferrer">{children}</a>;
  }
  if (target.kind === "anchor") {
    return <a {...rest} href={target.href}>{children}</a>;
  }
  const directory = existence === "directory";
  // 远程时目录不可点，显示为普通文字。
  if (remote && directory) {
    return <span title={href ?? undefined}>{children}</span>;
  }
  if (target.kind === "file" && onOpenPath !== undefined && (!isLocalPath(target.path) || found(existence))) {
    return (
      <PathButton path={target.path} line={target.line} directory={directory} remote={remote} onOpenPath={onOpenPath}>
        {children}
      </PathButton>
    );
  }
  // 没确认存在的项目外路径、或这里没法打开文件：只显示文字，不生成会跳到兜底页的链接。
  return <span title={href ?? undefined}>{children}</span>;
}

const PATH_BUTTON_CLASS =
  "md-path inline cursor-pointer rounded-xs border-0 bg-transparent p-0 text-left text-primary-text underline underline-offset-2 [font:inherit] outline-none hover:decoration-2 focus-visible:ring-2 focus-visible:ring-ring";

function found(existence: FileExistence | null): existence is "file" | "directory" {
  return existence === "file" || existence === "directory";
}

/**
 * 路径链接：文件单击在右侧文件面板预览并定位到行，本机时 ⌘ / Ctrl 单击项目内用本机编辑器打开、项目外在文件管理器里显示；
 * 远程时 ⌘ / Ctrl 单击也按普通单击走右侧预览；目录仅本机可点（在文件管理器里打开）。
 */
function PathButton({
  path,
  line,
  directory = false,
  remote = false,
  onOpenPath,
  children,
}: {
  path: string;
  line: number | null;
  directory?: boolean;
  remote?: boolean;
  onOpenPath: NonNullable<MarkdownLinkHandlers["onOpenPath"]>;
  children: ReactNode;
}) {
  const t = useT();
  const text = t.feedback.markdown;
  const where = line === null ? path : text.pathAtLine(path, line);
  const hint = remote
    ? isLocalPath(path)
      ? text.remoteLocalPathHint
      : text.remotePathHint
    : directory
      ? text.directoryHint
      : isLocalPath(path)
        ? text.localPathHint
        : text.pathHint;
  return (
    <button
      type="button"
      className={PATH_BUTTON_CLASS}
      title={`${where}\n${hint}`}
      data-path={path}
      data-line={line ?? undefined}
      data-directory={directory ? "true" : undefined}
      onClick={(event: MouseEvent) =>
        onOpenPath(path, line, {
          external: remote ? false : event.metaKey || event.ctrlKey,
          ...(directory ? { directory: true } : {}),
        })
      }
    >
      {children}
    </button>
  );
}

/** 代码块里的 `<code>` 不做路径识别：那是代码，不是引用。 */
const InsidePre = createContext(false);

/** 行内代码：像路径、且本机确认文件或目录存在时变成链接（保留等宽灰底）。 */
function CodeElement(props: ComponentProps<"code"> & { node?: unknown }) {
  const { node, children, ...rest } = props;
  void node;
  const insidePre = useContext(InsidePre);
  const { onOpenPath, files } = useContext(MarkdownLinkContext);
  const { workRoot, remote } = useContext(MarkdownRenderContext);
  const text = typeof children === "string" ? children : null;
  const reference = !insidePre && files !== undefined && text !== null ? resolvePathText(text, workRoot) : null;
  const existence = useFileExistence(reference?.path ?? null);
  const code = <code {...rest}>{children}</code>;
  const directory = existence === "directory";
  if (reference === null || !found(existence) || onOpenPath === undefined || (remote && directory)) return code;
  return (
    <PathButton path={reference.path} line={reference.line} directory={directory} remote={remote} onOpenPath={onOpenPath}>
      {code}
    </PathButton>
  );
}

/** 正文里由 remarkFilePaths 切出来的路径片段；其余 span（@ 高亮等）原样。 */
function SpanElement(props: ComponentProps<"span"> & { node?: unknown; "data-path-token"?: string }) {
  const { node, ...rest } = props;
  void node;
  const token = rest["data-path-token"];
  if (typeof token !== "string") return <span {...rest} />;
  return <PathToken token={token} />;
}

function PathToken({ token }: { token: string }) {
  const { onOpenPath } = useContext(MarkdownLinkContext);
  const { workRoot, remote } = useContext(MarkdownRenderContext);
  const candidates = useMemo(() => pathTokenCandidates(token, workRoot), [token, workRoot]);
  // 候选最多 4 个，固定顺序调用 hook。
  const existence = [
    useFileExistence(candidates[0]?.path ?? null),
    useFileExistence(candidates[1]?.path ?? null),
    useFileExistence(candidates[2]?.path ?? null),
    useFileExistence(candidates[3]?.path ?? null),
  ];
  // 按顺序取第一个存在的；前面的还没确认完就先显示文字，免得链接范围先短后长地跳。
  let chosen: (typeof candidates)[number] | null = null;
  let directory = false;
  for (const [position, candidate] of candidates.entries()) {
    const state = existence[position] ?? null;
    if (found(state)) {
      chosen = candidate;
      directory = state === "directory";
      break;
    }
    if (state !== "missing") break;
  }
  if (chosen === null || onOpenPath === undefined || (remote && directory)) return <>{token}</>;
  return (
    <>
      {chosen.before}
      <PathButton path={chosen.path} line={chosen.line} directory={directory} remote={remote} onOpenPath={onOpenPath}>
        {chosen.text}
      </PathButton>
      {chosen.after}
    </>
  );
}

function PreBlock(props: ComponentProps<"pre"> & { node?: unknown }) {
  const { node, ...rest } = props;
  void node;
  const t = useT();
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const value = preRef.current?.innerText ?? "";
    void navigator.clipboard
      ?.writeText(value)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };
  return (
    <div className="md-code">
      <div className="md-code-bar">
        <span>{t.feedback.markdown.code}</span>
        <button type="button" onClick={copy} title={t.feedback.markdown.copyCode}>
          {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
          {copied ? t.feedback.markdown.copied : t.feedback.markdown.copy}
        </button>
      </div>
      <InsidePre.Provider value={true}>
        <pre ref={preRef} {...rest} />
      </InsidePre.Provider>
    </div>
  );
}
