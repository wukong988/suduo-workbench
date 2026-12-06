import { useQueryClient } from "@tanstack/react-query";
import { ROOM_FILE_MAX_BYTES, type RoomDto } from "@suduo/cloud-contracts";
import { isRemote, REMOTE_UPLOAD_LIMIT_BYTES } from "../../../app/remote.js";
import { useTouchDevice } from "../../../app/touch.js";
import {
  ArchiveIcon,
  ArrowUpIcon,
  AtSignIcon,
  CameraIcon,
  FileIcon,
  ImageIcon,
  PaperclipIcon,
  PlusIcon,
  RotateCwIcon,
  SendHorizontalIcon,
  VideoIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { classifyFailure } from "../../../feedback/classify.js";
import { InlineError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { useKeyboardOpen } from "../../../ui/use-visual-viewport.js";
import { formatBytes } from "../../requirements/format.js";
import {
  addDraftFiles,
  draftKey,
  removeDraftFile,
  retryDraftFile,
  updateDraft,
  useRoomDraft,
  type DraftFile,
} from "../drafts.js";
import { newClientId, sendRoomMessage } from "../pending.js";
import { useRoomMentions } from "../useRoomMentions.js";
import { VoiceInputButton } from "../../voice/VoiceInputButton.js";
import { appendDictation } from "../../voice/append-dictation.js";
import { useVoiceTerms } from "../../voice/voice-terms.js";
import { RoomMentionTextarea } from "./RoomMentionTextarea.js";

/**
 * 房间输入框（需求十一）：Enter 发送、Shift+Enter 换行（触屏上 Enter 换行、⌘/Ctrl+Enter 发送）、拼音选字的回车不发送；
 * `@` 弹候选（真人在前、Agent 在后，不可用的置灰说明原因；离线的照样可 @，未共享的回车即申请共享；
 * 当前项不能选时回车照常发送）；
 * 粘贴 / 拖放 / 选择文件立即上传（带进度、可移除、失败可重试）；归档的房间只读。
 * 发送：先本地占位，失败把内容放回这里并原地提示，再发沿用同一个 clientId。
 */
export function RoomComposer({
  room,
  threadRootId,
  placeholder,
  autoFocus = false,
}: {
  room: RoomDto;
  threadRootId: string | null;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const t = useT();
  const text = t.rooms.composer;
  const phone = useLayoutTier() === "phone";
  const touch = useTouchDevice() || phone;
  const keyboardOpen = useKeyboardOpen();
  const queryClient = useQueryClient();
  const key = draftKey(room.id, threadRootId);
  const [draft, update] = useRoomDraft(key);
  const archived = room.archivedAt !== null;
  const [dragActive, setDragActive] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const pendingMentionRef = useRef(false);
  const dragDepth = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const listboxId = `room-mention-${room.id}-${threadRootId ?? "main"}`;

  const uploading = draft.files.some((file) => file.state === "uploading");
  const doneFiles = draft.files.filter((file) => file.state === "done" && file.result !== null);
  const canSend = !archived && !uploading && (draft.text.trim() !== "" || doneFiles.length > 0);

  const mentions = useRoomMentions({
    room,
    listboxId,
    text: draft.text,
    picked: draft.picked,
    disabled: archived,
    autoGrowMaxHeight: phone ? 144 : 200,
    onUpdate: (updater, reason) =>
      update((current) => {
        const next = updater({ text: current.text, picked: current.picked });
        return {
          ...current,
          text: next.text,
          picked: next.picked,
          ...(reason === "input" ? { error: null } : {}),
        };
      }),
    onEnterSubmit: () => send(),
  });

  useEffect(() => {
    if (autoFocus && !phone) mentions.textareaRef.current?.focus();
  }, [autoFocus, mentions.textareaRef, phone]);

  // 手机端从「＋」底部面板选「@ 提及」时，等面板关闭并完成焦点归还后再聚焦输入框并展开 @ 候选。
  const insertAtTriggerRef = useRef(mentions.insertAtTrigger);
  insertAtTriggerRef.current = mentions.insertAtTrigger;
  useEffect(() => {
    if (plusMenuOpen || !pendingMentionRef.current) return undefined;
    pendingMentionRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      insertAtTriggerRef.current();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [plusMenuOpen]);

  const send = () => {
    if (!canSend) return;
    const body = draft.text.trim();
    const files = doneFiles;
    const fileIds = files.map((file) => file.result?.id ?? "");
    const retry = draft.retry;
    // 失败后原样再发：沿用那次的 clientId（服务端按它合并，响应丢了也不会多出一条）。
    const clientId =
      retry !== null && retry.body === body && retry.fileIds.join(",") === fileIds.join(",") ? retry.clientId : newClientId();
    const collectedMentions = mentions.collect(body);
    const picked = draft.picked;
    update((current) => ({
      ...current,
      text: "",
      files: current.files.filter((file) => !files.some((sent) => sent.localId === file.localId)),
      picked: [],
      retry: null,
      error: null,
    }));
    mentions.closePicker();
    void sendRoomMessage(queryClient, {
      clientId,
      roomId: room.id,
      threadRootId,
      body,
      mentions: collectedMentions,
      files: files.flatMap((file) => (file.result === null ? [] : [file.result])),
      author: mentions.me,
      createdAt: new Date().toISOString(),
    }).catch((cause: unknown) => {
      // 没发出去：内容放回输入框（输入框里已有新写的字时接在后面），原地提示，可直接再发。
      updateDraft(key, (current) => ({
        ...current,
        text: current.text.trim() === "" ? body : `${body}\n${current.text}`,
        files: [...files, ...current.files.filter((file) => !files.some((sent) => sent.localId === file.localId))],
        picked: [...picked, ...current.picked],
        retry: { clientId, body, fileIds },
        error: classifyFailure(cause),
      }));
    });
  };

  const takeFiles = (files: readonly File[]) => {
    if (files.length > 0 && !archived) addDraftFiles(key, room.id, files);
  };

  // 语音输入：转写出的文字接到草稿后面，不自动发（需求：语音输入）。
  const voiceTerms = useVoiceTerms(room.projectId, [room.name]);
  const voiceInput = (
    <VoiceInputButton
      terms={voiceTerms}
      disabled={archived}
      onText={(dictated) => updateDraft(key, (current) => ({ ...current, text: appendDictation(current.text, dictated) }))}
    />
  );

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (files.length === 0) return;
    event.preventDefault();
    takeFiles(files);
  };

  if (archived) {
    return (
      <div
        className={cn(
          "flex items-center gap-2 rounded-lg border border-dashed border-border px-3.5 py-3 text-small text-subtle-foreground",
          phone && "rounded-none border-x-0 border-b-0 border-solid bg-card px-4 pt-3 pb-[calc(12px+var(--safe-bottom))]",
        )}
        data-testid="room-composer-archived"
      >
        <ArchiveIcon className="size-4 shrink-0" aria-hidden="true" />
        {text.archived}
      </div>
    );
  }

  if (phone) {
    const mobilePlaceholder = threadRootId === null ? text.placeholderMobile : placeholder;
    return (
      <div
        className={cn(
          "relative border-t border-border bg-card px-3 pt-2",
          keyboardOpen ? "pb-2" : "pb-[calc(8px+var(--safe-bottom))]",
        )}
        style={{ marginBottom: "var(--keyboard-inset)" }}
        data-testid="room-composer"
      >
        {draft.error === null ? null : (
          <div className="mb-2 flex items-center gap-2" data-testid="room-send-error">
            <div className="min-w-0 flex-1">
              <InlineError kind={draft.error.kind}>{text.sendFailed(draft.error.message)}</InlineError>
            </div>
            <Button size="sm" variant="ghost" className="min-h-11 shrink-0 px-2.5" onClick={send} disabled={!canSend}>
              <RotateCwIcon className="size-3.5" />
              {text.retry}
            </Button>
          </div>
        )}
        {draft.files.length === 0 ? null : (
          <ul className="m-0 mb-2 flex list-none flex-wrap gap-1.5 p-0" aria-label={text.filesLabel}>
            {draft.files.map((file) => (
              <DraftFileChip
                key={file.localId}
                file={file}
                phone
                onRemove={() => removeDraftFile(key, file.localId)}
                onRetry={() => retryDraftFile(key, room.id, file.localId)}
              />
            ))}
          </ul>
        )}
        <div className="flex items-end gap-2">
          <AdaptiveMenu open={plusMenuOpen} onOpenChange={setPlusMenuOpen}>
            <AdaptiveMenuTrigger asChild>
              <button
                type="button"
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-foreground outline-none transition-colors active:bg-muted-strong focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={text.moreLabel}
                data-testid="room-composer-plus"
              >
                <PlusIcon className="size-5" aria-hidden="true" />
              </button>
            </AdaptiveMenuTrigger>
            <AdaptiveMenuContent align="start" title={text.moreTitle}>
              <AdaptiveMenuItem onSelect={() => cameraInputRef.current?.click()}>
                <CameraIcon aria-hidden="true" />
                {text.takePhoto}
              </AdaptiveMenuItem>
              <AdaptiveMenuItem onSelect={() => albumInputRef.current?.click()}>
                <ImageIcon aria-hidden="true" />
                {text.photoLibrary}
              </AdaptiveMenuItem>
              <AdaptiveMenuItem onSelect={() => fileInputRef.current?.click()}>
                <FileIcon aria-hidden="true" />
                {text.chooseFile}
              </AdaptiveMenuItem>
              <AdaptiveMenuItem
                onSelect={() => {
                  pendingMentionRef.current = true;
                }}
              >
                <AtSignIcon aria-hidden="true" />
                {text.mentionAction}
              </AdaptiveMenuItem>
            </AdaptiveMenuContent>
          </AdaptiveMenu>

          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            aria-label={text.takePhoto}
            data-testid="room-composer-camera-input"
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              takeFiles(files);
            }}
          />
          <input
            ref={albumInputRef}
            type="file"
            accept="image/*,video/*"
            multiple
            hidden
            aria-label={text.photoLibrary}
            data-testid="room-composer-album-input"
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              takeFiles(files);
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            aria-label={text.fileInputLabel}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              takeFiles(files);
            }}
          />

          <label htmlFor={`${listboxId}-input`} className="sr-only">
            {threadRootId === null ? text.messageLabel(room.name) : text.replyLabel}
          </label>
          <RoomMentionTextarea
            id={`${listboxId}-input`}
            mentions={mentions}
            pickerPlacement="top"
            wrapperClassName="min-w-0 flex-1 max-md:static"
            rows={1}
            placeholder={mobilePlaceholder}
            data-testid="room-composer-input"
            className="block max-h-[144px] min-h-11 w-full resize-none overflow-y-auto rounded-md border border-border bg-muted/50 px-3 py-2.5 text-[16px] leading-[22px] text-foreground outline-none placeholder:text-subtle-foreground focus:border-border-strong"
            onPaste={onPaste}
          />

          {voiceInput}

          <button
            type="button"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground outline-none transition-colors active:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted-strong disabled:text-disabled-foreground"
            data-testid="room-send"
            disabled={!canSend}
            title={uploading ? text.waitForUpload : text.send}
            aria-label={text.send}
            onClick={send}
          >
            <ArrowUpIcon className="size-5" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative"
      data-testid="room-composer"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDragEnter={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        dragDepth.current += 1;
        setDragActive(true);
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragActive(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        takeFiles([...event.dataTransfer.files]);
      }}
    >
      {draft.error === null ? null : (
        <div className="mb-1.5 flex items-center gap-2" data-testid="room-send-error">
          <InlineError kind={draft.error.kind}>{text.sendFailed(draft.error.message)}</InlineError>
          <Button size="sm" variant="ghost" className="h-6 px-1.5" onClick={send} disabled={!canSend}>
            <RotateCwIcon className="size-3" />
            {text.retry}
          </Button>
        </div>
      )}
      <div
        className={cn(
          "relative rounded-lg border bg-card shadow-1 transition-colors focus-within:border-border-strong",
          dragActive ? "border-primary bg-primary-soft" : "border-border",
        )}
      >
        {dragActive ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg text-small font-medium text-primary-text">
            {text.dropFiles}
          </div>
        ) : null}
        {draft.files.length === 0 ? null : (
          <ul className="m-0 flex list-none flex-wrap gap-1.5 px-3 pt-2.5 pb-0" aria-label={text.filesLabel}>
            {draft.files.map((file) => (
              <DraftFileChip
                key={file.localId}
                file={file}
                onRemove={() => removeDraftFile(key, file.localId)}
                onRetry={() => retryDraftFile(key, room.id, file.localId)}
              />
            ))}
          </ul>
        )}
        <label htmlFor={`${listboxId}-input`} className="sr-only">
          {threadRootId === null ? text.messageLabel(room.name) : text.replyLabel}
        </label>
        <RoomMentionTextarea
          id={`${listboxId}-input`}
          mentions={mentions}
          pickerPlacement="top"
          rows={1}
          placeholder={placeholder}
          data-testid="room-composer-input"
          className="block max-h-[200px] min-h-11 w-full resize-none overflow-y-auto border-0 bg-transparent px-3.5 pt-2.5 pb-1 text-body text-foreground outline-none placeholder:text-subtle-foreground touch:text-[16px]"
          onPaste={onPaste}
        />
        <div className="flex items-center gap-1 px-2 pt-1 pb-2">
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-small text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            title={text.attachTitle}
            data-testid="room-attach"
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon className="size-3.5" aria-hidden="true" />
            {text.attach}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            aria-label={text.fileInputLabel}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              takeFiles(files);
            }}
          />
          <button
            type="button"
            className="inline-flex h-7 items-center rounded-sm px-2 text-small text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            title={text.mentionTitle}
            aria-label={text.mentionLabel}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => mentions.insertAtTrigger()}
          >
            @
          </button>
          {voiceInput}
          {/* 话题面板里的输入框较窄：提示放不下时省略，不换成两行。 */}
          <span
            className="ml-1 hidden min-w-0 truncate text-caption text-subtle-foreground sm:inline"
            title={touch ? text.keyHintTouch : text.keyHint}
          >
            {touch ? text.keyHintTouch : text.keyHint}
          </span>
          <div className="flex-1" />
          <button
            type="button"
            className="inline-flex size-8 items-center justify-center rounded-md bg-primary text-primary-foreground outline-none hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted-strong disabled:text-disabled-foreground"
            data-testid="room-send"
            disabled={!canSend}
            title={uploading ? text.waitForUpload : touch ? text.send : text.sendTitle}
            aria-label={text.send}
            onClick={send}
          >
            <SendHorizontalIcon className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

function DraftFileChip({
  file,
  phone = false,
  onRemove,
  onRetry,
}: {
  file: DraftFile;
  phone?: boolean;
  onRemove(): void;
  onRetry(): void;
}) {
  const text = useT().rooms.composer.file;
  const Icon = file.kind === "image" ? ImageIcon : file.kind === "video" ? VideoIcon : FileIcon;
  return (
    <li
      className={cn(
        "flex w-[200px] flex-col gap-1 rounded-sm px-2 py-1.5 text-caption",
        phone && "w-full",
        file.state === "failed" ? "bg-danger-soft" : "bg-muted",
      )}
      data-testid="room-draft-file"
      data-state={file.state}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-foreground" title={file.name}>{file.name}</span>
        {file.state === "failed" && file.size <= (isRemote() ? Math.min(ROOM_FILE_MAX_BYTES, REMOTE_UPLOAD_LIMIT_BYTES) : ROOM_FILE_MAX_BYTES) ? (
          <button
            type="button"
            className={cn(
              "inline-flex items-center justify-center rounded-xs text-muted-foreground hover:bg-background hover:text-foreground",
              phone ? "size-11 -my-1.5" : "size-5",
            )}
            aria-label={text.retry(file.name)}
            onClick={onRetry}
          >
            <RotateCwIcon className={phone ? "size-4" : "size-3"} />
          </button>
        ) : null}
        <button
          type="button"
          className={cn(
            "inline-flex items-center justify-center rounded-xs text-muted-foreground hover:bg-background hover:text-foreground",
            phone ? "size-11 -my-1.5 -mr-1.5" : "size-5",
          )}
          aria-label={text.remove(file.name)}
          onClick={onRemove}
        >
          <XIcon className={phone ? "size-4" : "size-3"} />
        </button>
      </span>
      {file.state === "uploading" ? (
        <Progress value={file.progress} aria-label={text.progress(file.name)} />
      ) : file.state === "failed" ? (
        <span className="truncate text-danger" title={file.error ?? undefined}>{file.error ?? text.failed}</span>
      ) : (
        <span className="text-subtle-foreground">{formatBytes(file.size)}</span>
      )}
    </li>
  );
}
