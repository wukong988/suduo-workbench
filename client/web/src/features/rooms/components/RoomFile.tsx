import type { RoomFileDto, RoomFileKind } from "@suduo/cloud-contracts";
import { DownloadIcon, EyeIcon, FileIcon, FileTextIcon } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { api } from "../../../api/client.js";
import { MediaGallery, useMediaItems } from "../../../components/media-viewer/gallery.js";
import { mediaKindOf, type MediaItem } from "../../../components/media-viewer/model.js";
import { Button } from "@/components/ui/button";
import { formatBytes } from "../../requirements/format.js";
import { useT } from "../../../i18n/provider.js";

/**
 * 出缩略图的图片类型：浏览器能直接显示、远程也会按原类型内联给出的（file-types.ts 的 INLINE_AS_IS）。
 * svg 远程一律按附件给（可能带脚本），heic 浏览器显示不了，这两种按文件卡片。
 */
const THUMBNAIL_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"]);

/** 能在消息、评论里显示的文件：房间文件与评论文件都有这几项。 */
export interface DisplayFile {
  id: string;
  fileName: string;
  contentType: string;
  kind: RoomFileKind;
  sizeBytes: number;
}

/** 文件地址：inline = 浏览器里直接看，否则下载。 */
export type FileUrl = (fileId: string, disposition?: "inline" | "attachment") => string;

export function canShowThumbnail(file: Pick<DisplayFile, "kind" | "contentType">): boolean {
  const type = file.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return file.kind === "image" && THUMBNAIL_TYPES.has(type);
}

/**
 * 消息里的文件（需求 4.4）：图片内联缩略（点开灯箱）、视频直接播放（可拖动进度，靠 Range 分段）、
 * 其他文件（含不能缩略的图片）一张卡片（名字、大小、下载）。
 */
export function RoomFiles({ files }: { files: readonly RoomFileDto[] }) {
  if (files.length === 0) return null;
  return (
    <div className="mt-1.5" data-testid="room-files">
      <FileGallery files={files} urlFor={api.roomFileUrl} previewDocuments />
    </div>
  );
}

/** 文件陈列里的文件对应到查看器里的一项。 */
export function mediaItemsOf(files: readonly DisplayFile[], urlFor: FileUrl): MediaItem[] {
  return files.map((file) => ({
    key: file.id,
    name: file.fileName,
    kind: mediaKindOf(file.contentType, file.fileName),
    src: urlFor(file.id, "inline"),
    downloadUrl: urlFor(file.id),
    sizeBytes: file.sizeBytes,
  }));
}

/**
 * 文件陈列（房间消息与需求评论共用）：缩略图 / 视频 / 文件卡片；点开进文件查看器，
 * 在所在范围（讨论房间、话题、需求详情）的文件之间左右切换（需求：文件查看器）。
 * `actions` 给每个文件追加操作（如评论文件的「存为附件」）：卡片上排在下载前，缩略图与视频下方单独一行。
 */
export function FileGallery(props: Parameters<typeof FileGalleryInner>[0]) {
  if (props.files.length === 0) return null;
  return (
    <MediaGallery inherit>
      <FileGalleryInner {...props} />
    </MediaGallery>
  );
}

function FileGalleryInner({
  files,
  urlFor,
  actions,
  previewDocuments = false,
}: {
  files: readonly DisplayFile[];
  urlFor: FileUrl;
  actions?: (file: DisplayFile) => ReactNode;
  /** PDF 与文本类文件卡片上多一个「在新标签页预览」（评论文件按附件的规则可预览）。 */
  previewDocuments?: boolean;
}) {
  const t = useT();
  const items = useMemo(() => mediaItemsOf(files, urlFor), [files, urlFor]);
  const { anchorRef, open } = useMediaItems(items);
  const withActions = (file: DisplayFile, node: ReactNode) =>
    actions === undefined ? (
      node
    ) : (
      <div key={file.id} className="flex flex-col items-start gap-1">
        {node}
        <div className="flex items-center gap-1">{actions(file)}</div>
      </div>
    );
  return (
    <div ref={anchorRef} className="flex flex-wrap gap-2">
      {files.map((file) => {
        if (canShowThumbnail(file)) {
          return withActions(
            file,
            <ImageThumbnail key={file.id} file={file} urlFor={urlFor} onOpen={() => open(file.id)} />,
          );
        }
        if (file.kind === "video") {
          return withActions(
            file,
            <video
              key={file.id}
              controls
              preload="metadata"
              src={urlFor(file.id, "inline")}
              aria-label={t.rooms.files.video(file.fileName)}
              className="max-h-72 max-w-[min(420px,100%)] rounded-md bg-black"
              data-testid="room-video"
            />,
          );
        }
        if (file.contentType.startsWith("audio/")) {
          return withActions(
            file,
            <audio
              key={file.id}
              controls
              preload="metadata"
              src={urlFor(file.id, "inline")}
              aria-label={t.rooms.files.audio(file.fileName)}
              className="h-10 max-w-[min(360px,100%)]"
              data-testid="room-audio"
            />,
          );
        }
        return (
          <FileCard
            key={file.id}
            file={file}
            urlFor={urlFor}
            extra={actions?.(file)}
            previewDocuments={previewDocuments}
            onOpen={() => open(file.id)}
          />
        );
      })}
    </div>
  );
}

/** 图片缩略：取不到 / 显示不了（onError）时退回文件卡片，不留破图。 */
function ImageThumbnail({
  file,
  urlFor,
  onOpen,
}: {
  file: DisplayFile;
  urlFor: FileUrl;
  onOpen(): void;
}) {
  const t = useT();
  const [broken, setBroken] = useState(false);
  // 退回文件卡片时不再带操作：外层（withActions）已经在下方给过一次。
  if (broken) return <FileCard file={file} urlFor={urlFor} onOpen={onOpen} />;
  return (
    <button
      type="button"
      className="overflow-hidden rounded-md border border-border bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={t.rooms.files.viewImage(file.fileName)}
      onClick={onOpen}
    >
      <img
        src={urlFor(file.id, "inline")}
        alt={file.fileName}
        loading="lazy"
        className="block max-h-48 max-w-[280px] object-cover"
        onError={() => setBroken(true)}
      />
    </button>
  );
}

function FileCard({
  file,
  urlFor,
  extra,
  previewDocuments = false,
  onOpen,
}: {
  file: DisplayFile;
  urlFor: FileUrl;
  extra?: ReactNode;
  previewDocuments?: boolean;
  /** 点名字（与预览按钮）进文件查看器。 */
  onOpen(): void;
}) {
  const t = useT();
  const contentType = file.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const document =
    (contentType.startsWith("text/") && contentType !== "text/html") ||
    contentType === "application/pdf" ||
    contentType === "application/json" ||
    contentType === "application/x-ndjson" ||
    contentType === "application/xml";
  const Icon = document ? FileTextIcon : FileIcon;
  return (
    <div className="flex h-12 max-w-[360px] min-w-[220px] items-center gap-2.5 rounded-md border border-border bg-card pr-1.5 pl-3 max-md:h-14 max-md:w-full max-md:max-w-full max-md:min-w-0 max-md:pr-0.5" data-testid="room-file-card">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={t.common.mediaViewer.open(file.fileName)}
        onClick={onOpen}
        data-testid="room-file-open"
      >
        <Icon className="size-5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-small font-medium text-foreground" title={file.fileName}>{file.fileName}</span>
          <span className="text-caption text-subtle-foreground">{formatBytes(file.sizeBytes)}</span>
        </span>
      </button>
      {extra}
      {/* PDF 与文本类在查看器里能直接看，给一个显眼的预览按钮（点名字也一样）。 */}
      {previewDocuments && document ? (
        <Button size="icon-sm" variant="ghost" className="max-md:size-11" aria-label={t.rooms.files.preview(file.fileName)} onClick={onOpen}>
          <EyeIcon />
        </Button>
      ) : null}
      <Button asChild size="icon-sm" variant="ghost" className="max-md:size-11">
        <a href={urlFor(file.id)} download={file.fileName} aria-label={t.rooms.files.download(file.fileName)}>
          <DownloadIcon />
        </a>
      </Button>
    </div>
  );
}
