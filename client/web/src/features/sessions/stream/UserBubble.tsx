import { FileIcon, FileTextIcon, ImageIcon, ZapIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../../api/client.js";
import { ImageLightboxDialog } from "../../../components/ImageLightbox.js";
import type { ConversationAttachment, ConversationMessage } from "../../../event-projection/reducer.js";
import { useT } from "../../../i18n/provider.js";
import { formatBytes, formatClock } from "../../../ui/format.js";
import { cn } from "@/lib/utils";
import { TextWithSessionLinks } from "../session-links.js";
import type { TurnViewActions } from "./TurnView.js";

/**
 * 用户消息。归属三态只说能证实的那一种（需求 R3 / R4）：
 * 「已并入当前工作」的说明必须原样是「已记入当前正在跑的这一轮」——能证明的是这条话记进了哪一轮，
 * 不能证明模型在那一轮里读到了它，所以禁止任何「会送到」的表述（文字在字典 conversation.message）。
 */
export function UserBubble({
  message,
  inline = false,
  actions,
}: {
  message: ConversationMessage;
  inline?: boolean;
  actions?: TurnViewActions;
}) {
  const t = useT();
  const text = t.conversation.message;
  const [lightbox, setLightbox] = useState<{
    title: string;
    src: string;
    downloadUrl: string;
    downloadName: string;
    revealPath?: string;
  } | null>(null);

  const items: ConversationAttachment[] =
    message.attachmentItems ??
    message.attachments.map((attachmentId) => ({
      kind: "local-image" as const,
      attachmentId,
      fileName: baseNameOf(attachmentId) || text.imageAttachment,
    }));

  const images = items.filter(
    (item): item is Extract<ConversationAttachment, { kind: "local-image" | "image-url" }> =>
      item.kind === "local-image" || item.kind === "image-url",
  );
  const files = items.filter(
    (item): item is Extract<ConversationAttachment, { kind: "local-file" }> => item.kind === "local-file",
  );

  return (
    <article className={cn("flex flex-col items-end gap-1", inline && "my-1")} data-testid="user-message">
      <div
        className={cn(
          "max-w-[85%] rounded-lg px-3.5 py-2 text-body break-words whitespace-pre-wrap text-foreground",
          inline ? "border border-dashed border-border-strong bg-card" : "bg-muted",
        )}
      >
        {message.skills.length > 0 ? (
          <span className="mb-1 flex flex-wrap gap-1">
            {message.skills.map((skill) => (
              <span key={skill} className="inline-flex items-center gap-1 rounded-xs bg-primary-soft px-1.5 text-caption text-primary-text">
                <ZapIcon className="size-3" aria-hidden="true" />
                {skill}
              </span>
            ))}
          </span>
        ) : null}
        <TextWithSessionLinks text={message.text} />
        {images.length > 0 ? (
          <div className={cn("flex flex-wrap gap-1.5", message.text !== "" && "mt-1.5")}>
            {images.map((item, index) => (
              <BubbleImageItem
                key={item.kind === "local-image" ? `img:${item.attachmentId}:${String(index)}` : `url:${item.url}:${String(index)}`}
                item={item}
                projectId={actions?.projectId}
                fallbackLabel={text.imageAttachment}
                onOpen={(target) => setLightbox(target)}
              />
            ))}
          </div>
        ) : null}
        {files.length > 0 ? (
          <div className={cn("flex flex-wrap gap-1.5", (message.text !== "" || images.length > 0) && "mt-1.5")}>
            {files.map((file, index) => {
              const relativePath = `.suduo/attachments/${file.attachmentId}`;
              const canOpen = actions?.onOpenAttachment !== undefined;
              const isTextOrPdf = file.mediaType.startsWith("text/") || file.mediaType === "application/pdf";
              const Icon = isTextOrPdf ? FileTextIcon : FileIcon;
              return (
                <button
                  key={`file:${file.attachmentId}:${String(index)}`}
                  type="button"
                  disabled={!canOpen}
                  className={cn(
                    "inline-flex max-w-[280px] items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-left outline-none",
                    canOpen && "cursor-pointer hover:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring",
                  )}
                  data-testid="attachment-file-card"
                  data-attachment-id={file.attachmentId}
                  title={file.fileName}
                  onClick={() => actions?.onOpenAttachment?.(relativePath)}
                >
                  <Icon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-small font-medium text-foreground">{file.fileName}</span>
                    {file.size !== undefined ? (
                      <span className="text-caption text-subtle-foreground">{formatBytes(file.size)}</span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      <p className="m-0 text-caption text-subtle-foreground">
        {formatClock(message.ts)} ·{" "}
        <span
          data-testid="message-attribution"
          data-attribution={message.attribution}
          title={message.attribution === "merged" ? text.mergedNote : undefined}
        >
          {text.attribution[message.attribution]}
          {message.attribution === "merged" ? text.mergedSuffix(text.mergedNote) : null}
        </span>
        {message.interruptedNote ? <span data-testid="message-interrupted-note"> · {text.interruptedNote}</span> : null}
      </p>
      <ImageLightboxDialog
        open={lightbox !== null}
        onOpenChange={(open) => !open && setLightbox(null)}
        title={lightbox?.title ?? ""}
        src={lightbox?.src ?? ""}
        {...(lightbox === null ? {} : { downloadUrl: lightbox.downloadUrl, downloadName: lightbox.downloadName })}
        {...(lightbox?.revealPath !== undefined && actions?.onRevealAttachment !== undefined
          ? { onReveal: () => actions.onRevealAttachment?.(lightbox.revealPath!) }
          : {})}
      />
    </article>
  );
}

function BubbleImageItem({
  item,
  projectId,
  fallbackLabel,
  onOpen,
}: {
  item: Extract<ConversationAttachment, { kind: "local-image" | "image-url" }>;
  projectId: string | undefined;
  fallbackLabel: string;
  onOpen(target: { title: string; src: string; downloadUrl: string; downloadName: string; revealPath?: string }): void;
}) {
  const t = useT();
  const [broken, setBroken] = useState(false);

  if (item.kind === "local-image" && (projectId === undefined || projectId === "" || typeof api.fileRawUrl !== "function")) {
    return (
      <span className="inline-flex items-center gap-1 rounded-xs bg-card px-1.5 text-caption text-muted-foreground" data-testid="attachment-chip">
        <ImageIcon className="size-3" aria-hidden="true" />
        {fallbackLabel}
      </span>
    );
  }

  const relativePath = item.kind === "local-image" ? `.suduo/attachments/${item.attachmentId}` : undefined;
  const src = item.kind === "local-image" ? api.fileRawUrl(projectId!, relativePath!) : item.url;
  const title = item.fileName || fallbackLabel;
  const open = () =>
    onOpen({
      title,
      src,
      downloadUrl: src,
      downloadName: title,
      ...(relativePath === undefined ? {} : { revealPath: relativePath }),
    });

  if (broken) {
    return (
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-xs border border-border bg-card px-2 py-0.5 text-caption text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="attachment-chip"
        aria-label={t.rooms.files.viewImage(title)}
        onClick={open}
      >
        <ImageIcon className="size-3" aria-hidden="true" />
        {fallbackLabel}
      </button>
    );
  }

  return (
    <button
      type="button"
      className="group overflow-hidden rounded-md border border-border bg-card outline-none transition-opacity hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="attachment-chip"
      aria-label={t.rooms.files.viewImage(title)}
      onClick={open}
    >
      <img
        src={src}
        alt={title}
        loading="lazy"
        className="block max-h-44 max-w-[240px] object-cover"
        onError={() => setBroken(true)}
      />
    </button>
  );
}

function baseNameOf(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  const last = normalized.slice(normalized.lastIndexOf("/") + 1);
  return last;
}
