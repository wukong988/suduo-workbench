import type {
  RoomSharePreviewDto,
  RoomSharePreviewRequest,
  SessionDto,
} from "@suduo/client-contracts";
import type { RoomDto, RoomMessageDto } from "@suduo/cloud-contracts";
import { ShieldAlertIcon, UploadIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AdaptiveDialog as Dialog,
  AdaptiveDialogContent as DialogContent,
  AdaptiveDialogDescription as DialogDescription,
  AdaptiveDialogFooter as DialogFooter,
  AdaptiveDialogHeader as DialogHeader,
  AdaptiveDialogTitle as DialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { RoomShareCardBody } from "../collab/RoomShareCardBody.js";
import { useFinishedSessionRounds } from "../collab/SnapshotDialog.js";
import { RoomMentionTextarea } from "../rooms/components/RoomMentionTextarea.js";
import { messageAuthorName } from "../rooms/model.js";
import { useRoomMentions, type MentionTextValue } from "../rooms/useRoomMentions.js";
import { topicPreviewText } from "./session-links.js";
import {
  formatSharePreviewSource,
  recentThreadCandidates,
  roomShareMessageHref,
  type ShareToRoomTarget,
} from "./room-share-card.js";
import { defaultRoomIdOf, shareableRoomsOf } from "./share-room.js";

const NEW_MESSAGE_THREAD = "__new__";

/**
 * 分享回合到讨论 · 第一步：选择要分享的回合（复用会话快照的回合拉取逻辑）。
 * 选好后交给 `ShareContentToRoomDialog` 预览并发布。
 */
export function ShareRoundsPickerDialog({
  sessionId,
  onClose,
  onConfirm,
}: {
  sessionId: string;
  onClose(): void;
  onConfirm(rounds: number[]): void;
}) {
  const t = useT();
  const text = t.sessions.roomShareCard.pickRounds;
  const { rounds, chosen, toggle } = useFinishedSessionRounds(sessionId);

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent size="md" data-testid="share-rounds-dialog">
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>{text.description}</DialogDescription>
        </DialogHeader>
        {rounds === null ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : rounds.length === 0 ? (
          <p className="m-0 text-small text-muted-foreground">{text.none}</p>
        ) : (
          <ul className="m-0 flex max-h-80 list-none flex-col gap-1.5 overflow-y-auto p-0">
            {rounds.map((round) => {
              const id = `share-round-${String(round.index)}`;
              return (
                <li key={round.index} className="flex items-start gap-2 text-small">
                  <Checkbox
                    id={id}
                    className="mt-0.5"
                    checked={chosen.has(round.index)}
                    onCheckedChange={(value) => toggle(round.index, value === true)}
                    data-testid="share-rounds-item"
                  />
                  <label htmlFor={id} className="min-w-0 cursor-pointer text-foreground">
                    {text.round(round.index, round.userText)}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t.feedback.dialog.cancel}
          </Button>
          <Button
            variant="primary"
            disabled={chosen.size === 0}
            data-testid="share-rounds-next"
            onClick={() => onConfirm([...chosen].sort((a, b) => a - b))}
          >
            {text.next}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface ShareContentToRoomDialogProps {
  session: SessionDto;
  /** 会话所属项目的讨论列表（由 SessionRuntime 取好传入）。 */
  rooms: readonly RoomDto[];
  roomsLoading?: boolean;
  roomsError?: string | null;
  /** 会话所属远程项目 ID（拼出发布成功后的讨论跳转链接）。 */
  remoteProjectId: string;
  /** 需求会话关联的需求 ID，用于默认选中对应的需求讨论。 */
  requirementId?: string | null;
  /** 外部（Lark）会话关联的外部条目 ID，用于默认选中对应的外部讨论。 */
  externalItemId?: string | null;
  /** 要分享的目标内容；为 null 时关闭对话框。 */
  target: ShareToRoomTarget | null;
  onClose(): void;
  /** 点击成功提示里的跳转链接时的站内跳转回调。 */
  onNavigate?(path: string): void;
}

/**
 * 「把会话内容分享到讨论」对话框（讨论与会话互通 S3 / B4）：
 * 选讨论、选话题（可选）、写附言（可 @ 人 / Agent / 会话 / 所有人）、切换「带执行过程」（仅 rounds/message）、
 * 实时调 preview 预览卡片与疑似密钥警告，确认后发到讨论（clientId 在打开时生成、重试复用）。
 */
export function ShareContentToRoomDialog({
  session,
  rooms,
  roomsLoading = false,
  roomsError = null,
  remoteProjectId,
  requirementId = null,
  externalItemId = null,
  target,
  onClose,
  onNavigate,
}: ShareContentToRoomDialogProps) {
  const t = useT();
  const text = t.sessions.roomShareCard.dialog;
  const open = target !== null;
  const mentionPickerOpenRef = useRef(false);

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent
        size="lg"
        data-testid="share-card-dialog"
        onEscapeKeyDown={(event) => {
          if (mentionPickerOpenRef.current) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
        </DialogHeader>
        {target !== null ? (
          <ShareContentToRoomForm
            session={session}
            rooms={rooms}
            roomsLoading={roomsLoading}
            roomsError={roomsError}
            remoteProjectId={remoteProjectId}
            requirementId={requirementId}
            externalItemId={externalItemId}
            target={target}
            mentionPickerOpenRef={mentionPickerOpenRef}
            onClose={onClose}
            onNavigate={onNavigate}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function previewRequestOf(target: ShareToRoomTarget, withProcess: boolean): RoomSharePreviewRequest {
  if (target.kind === "rounds") return { kind: "rounds", rounds: target.rounds, withProcess };
  if (target.kind === "message") return { kind: "message", roundIndex: target.roundIndex, withProcess };
  return { kind: "excerpt", roundIndex: target.roundIndex, role: target.role, text: target.text };
}

function ShareContentToRoomForm({
  session,
  rooms,
  roomsLoading,
  roomsError,
  remoteProjectId,
  requirementId,
  externalItemId,
  target,
  mentionPickerOpenRef,
  onClose,
  onNavigate,
}: {
  session: SessionDto;
  rooms: readonly RoomDto[];
  roomsLoading: boolean;
  roomsError: string | null;
  remoteProjectId: string;
  requirementId: string | null;
  externalItemId: string | null;
  target: ShareToRoomTarget;
  mentionPickerOpenRef: MutableRefObject<boolean>;
  onClose(): void;
  onNavigate?: ((path: string) => void) | undefined;
}) {
  const t = useT();
  const text = t.sessions.roomShareCard.dialog;
  const roomDialogText = t.sessions.roomShare.dialog;
  const selectableRooms = useMemo(() => shareableRoomsOf(rooms), [rooms]);
  const roomsById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);
  const defaultRoomId = useMemo(
    () => defaultRoomIdOf(rooms, { requirementId, externalItemId }),
    [rooms, requirementId, externalItemId],
  );

  // 打开对话框时生成一次 clientId，本次对话框内失败重试时复用同一个。
  const clientIdRef = useRef<string>(crypto.randomUUID());

  const [roomId, setRoomId] = useState<string>(defaultRoomId);
  const [threadRootId, setThreadRootId] = useState<string>(NEW_MESSAGE_THREAD);
  const [threads, setThreads] = useState<RoomMessageDto[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [note, setNote] = useState<MentionTextValue>({ text: "", picked: [] });
  const [withProcess, setWithProcess] = useState(false);

  const [preview, setPreview] = useState<RoomSharePreviewDto | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<ReturnType<typeof classifyFailure> | null>(null);
  const previewSeqRef = useRef(0);

  const [submitting, setSubmitting] = useState(false);
  const [publishError, setPublishError] = useState<ReturnType<typeof classifyFailure> | null>(null);

  const selectedRoom = roomId === "" ? null : (roomsById.get(roomId) ?? null);
  const mentions = useRoomMentions({
    room: selectedRoom,
    listboxId: `share-card-mention-${roomId || "none"}`,
    text: note.text,
    picked: note.picked,
    disabled: submitting,
    onUpdate: (updater) => setNote(updater),
  });

  useEffect(() => {
    mentionPickerOpenRef.current = mentions.pickerOpen;
    return () => {
      mentionPickerOpenRef.current = false;
    };
  }, [mentionPickerOpenRef, mentions.pickerOpen]);

  const supportsProcess = target.kind === "rounds" || target.kind === "message";

  // 讨论列表异步到达后，若还没选中有效讨论则自动补上默认讨论。
  useEffect(() => {
    if (defaultRoomId === "") return;
    setRoomId((current) =>
      current !== "" && selectableRooms.some((room) => room.id === current) ? current : defaultRoomId,
    );
  }, [defaultRoomId, selectableRooms]);

  // 选定讨论后拉取最近 10 条顶层消息供选话题；换讨论时重置为「发成新消息」并清掉已选的 @。
  useEffect(() => {
    setThreadRootId(NEW_MESSAGE_THREAD);
    setNote((current) => (current.picked.length === 0 ? current : { ...current, picked: [] }));
    setThreads([]);
    if (roomId === "") {
      setThreadsLoading(false);
      return;
    }
    let cancelled = false;
    setThreadsLoading(true);
    void Promise.resolve()
      .then(() => api.listRoomMessages(roomId, { limit: 30 }))
      .then((response) => {
        if (!cancelled) setThreads(recentThreadCandidates(response.items, 10));
      })
      .catch(() => {
        if (!cancelled) setThreads([]);
      })
      .finally(() => {
        if (!cancelled) setThreadsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [roomId]);

  // 打开对话框或切换「带执行过程」开关时重取预览。
  useEffect(() => {
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    void Promise.resolve()
      .then(() => api.previewRoomShare(session.id, previewRequestOf(target, withProcess)))
      .then((result) => {
        if (previewSeqRef.current !== seq) return;
        setPreview(result);
        setPreviewError(null);
      })
      .catch((cause: unknown) => {
        if (previewSeqRef.current !== seq) return;
        setPreview(null);
        setPreviewError(classifyFailure(cause));
      })
      .finally(() => {
        if (previewSeqRef.current === seq) setPreviewLoading(false);
      });
  }, [session.id, target, withProcess]);

  const secretHits = preview?.secretHits ?? [];
  const canPublish = !submitting && !previewLoading && preview !== null && roomId !== "" && selectableRooms.length > 0;

  const publish = async () => {
    if (!canPublish || preview === null) return;
    setSubmitting(true);
    setPublishError(null);
    try {
      const collectedMentions = mentions.collect(note.text);
      const response = await api.publishRoomShare(session.id, {
        roomId,
        ...(threadRootId === NEW_MESSAGE_THREAD ? {} : { threadRootId }),
        body: note.text,
        ...(collectedMentions.length === 0 ? {} : { mentions: collectedMentions }),
        clientId: clientIdRef.current,
        card: preview.card,
      });
      const targetRoomName = roomsById.get(roomId)?.name ?? roomId;
      const targetThreadId = response.message.threadRootId ?? response.message.id;
      const href = roomShareMessageHref(remoteProjectId, roomId, targetThreadId);
      onClose();
      showMessage(
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>{text.published(targetRoomName)}</span>
          <a
            href={href}
            className="font-medium text-primary-text underline underline-offset-2"
            data-testid="room-share-published-link"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onNavigate?.(href);
            }}
          >
            {text.viewInRoom}
          </a>
        </span>,
        "success",
      );
    } catch (cause) {
      setPublishError(classifyFailure(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const threadOptionLabel = (message: RoomMessageDto): string => {
    const author = messageAuthorName(message, t);
    const previewText =
      topicPreviewText(message.body) ||
      (message.shareCard ? topicPreviewText(message.shareCard.title) : "") ||
      text.threadFallback(message.seq);
    return text.threadItem(author, previewText);
  };

  return (
    <>
      <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-0.5">
        {/* 目标讨论 */}
        <div className="flex flex-col gap-1.5 text-small">
          <label htmlFor="share-card-room-select" className="font-medium text-foreground">
            {text.roomLabel}
          </label>
          {roomsLoading && selectableRooms.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground">{roomDialogText.roomsLoading}</p>
          ) : roomsError !== null && selectableRooms.length === 0 ? (
            <InlineError kind="upstream_unavailable">{roomDialogText.roomsLoadFailed(roomsError)}</InlineError>
          ) : selectableRooms.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground">{roomDialogText.roomsEmpty}</p>
          ) : (
            <Select value={roomId} onValueChange={setRoomId}>
              <SelectTrigger id="share-card-room-select" data-testid="share-card-room-select" data-room-id={roomId}>
                <SelectValue placeholder={roomDialogText.roomPlaceholder} />
              </SelectTrigger>
              <SelectContent>
                {selectableRooms.map((room) => (
                  <SelectItem
                    key={room.id}
                    value={room.id}
                    data-testid="share-card-room-option"
                    data-room-id={room.id}
                  >
                    {room.kind === "project_default" ? `${room.name} (${roomDialogText.defaultRoomTag})` : room.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {/* 话题（可选） */}
        {selectableRooms.length > 0 ? (
          <div className="flex flex-col gap-1.5 text-small">
            <label htmlFor="share-card-thread-select" className="font-medium text-foreground">
              {text.threadLabel}
            </label>
            <Select value={threadRootId} onValueChange={setThreadRootId} disabled={roomId === ""}>
              <SelectTrigger
                id="share-card-thread-select"
                data-testid="share-card-thread-select"
                data-thread-id={threadRootId === NEW_MESSAGE_THREAD ? "" : threadRootId}
              >
                <SelectValue placeholder={threadsLoading ? text.threadsLoading : text.newMessage} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NEW_MESSAGE_THREAD} data-testid="share-card-thread-option" data-thread-id="">
                  {text.newMessage}
                </SelectItem>
                {threads.map((message) => (
                  <SelectItem
                    key={message.id}
                    value={message.id}
                    data-testid="share-card-thread-option"
                    data-thread-id={message.id}
                  >
                    {threadOptionLabel(message)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {/* 附言（可 @，可留空） */}
        <div className="flex flex-col gap-1.5 text-small">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="share-card-body-input" className="font-medium text-foreground">
              {text.bodyLabel}
            </label>
            {selectedRoom !== null ? (
              <button
                type="button"
                className="inline-flex h-6 items-center rounded-sm px-1.5 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                title={t.rooms.composer.mentionTitle}
                aria-label={t.rooms.composer.mentionLabel}
                disabled={submitting}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => mentions.insertAtTrigger()}
              >
                @
              </button>
            ) : null}
          </div>
          <RoomMentionTextarea
            id="share-card-body-input"
            mentions={mentions}
            pickerPlacement="bottom"
            rows={2}
            disabled={submitting}
            placeholder={text.bodyPlaceholder}
            data-testid="share-card-body"
            className="flex min-h-16 w-full resize-y rounded-sm border border-input bg-card px-2.5 py-2 text-body text-foreground placeholder:text-subtle-foreground transition-[border-color,box-shadow] duration-(--dur-fast) outline-none focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary-soft aria-invalid:border-danger aria-invalid:ring-3 aria-invalid:ring-danger-soft disabled:cursor-not-allowed disabled:bg-muted disabled:text-disabled-foreground"
          />
        </div>

        {/* 「带执行过程」开关（只对 rounds 和 message 有效） */}
        {supportsProcess ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2">
            <label htmlFor="share-card-with-process" className="flex cursor-pointer flex-col gap-0.5 text-small">
              <span className="font-medium text-foreground">{text.withProcessLabel}</span>
              <span className="text-caption text-muted-foreground">{text.withProcessHint}</span>
            </label>
            <Switch
              id="share-card-with-process"
              checked={withProcess}
              disabled={submitting}
              onCheckedChange={setWithProcess}
              data-testid="share-card-with-process"
            />
          </div>
        ) : null}

        {/* 疑似密钥警告（只提示，不拦截） */}
        {secretHits.length === 0 ? null : (
          <div
            className="rounded-md bg-warning-soft px-3 py-2 text-small text-foreground"
            data-testid="share-card-secrets"
          >
            <p className="m-0 flex items-center gap-1.5 font-medium">
              <ShieldAlertIcon className="size-3.5 text-warning" aria-hidden="true" />
              {text.secretsTitle(secretHits.length)}
            </p>
            <ul className="m-0 mt-1 list-none p-0 font-mono text-caption">
              {secretHits.map((hit, index) => (
                <li key={`${hit.field}-${String(index)}`}>
                  {hit.field} · {hit.kind} · {hit.excerpt}
                </li>
              ))}
            </ul>
            <p className="m-0 mt-1 text-caption text-muted-foreground">{text.secretsHint}</p>
          </div>
        )}

        {/* 预览卡片 */}
        <div className="flex flex-col gap-1.5 text-small">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">{text.previewLabel}</span>
            {preview === null ? null : (
              <span className="text-caption text-subtle-foreground">
                {text.previewSize(Math.max(1, Math.ceil(preview.sizeBytes / 1024)), Math.floor(preview.limitBytes / 1024))}
              </span>
            )}
          </div>
          {previewLoading ? (
            <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-card p-6 text-small text-muted-foreground">
              <Spinner size="sm" />
              <span>{text.previewLoading}</span>
            </div>
          ) : previewError !== null ? (
            <InlineError kind={previewError.kind}>{previewError.message}</InlineError>
          ) : preview !== null ? (
            <section
              className="flex flex-col gap-2 rounded-md border border-border bg-card px-3 py-2.5"
              data-testid="share-card-preview"
            >
              <header className="flex flex-col gap-0.5">
                <p className="m-0 text-caption text-muted-foreground">{formatSharePreviewSource(preview.card, t)}</p>
                <p className="m-0 text-small font-semibold text-foreground">{preview.card.title}</p>
              </header>
              <RoomShareCardBody kind={preview.card.kind} content={preview.card.content} />
            </section>
          ) : null}
        </div>

        {publishError === null ? null : (
          <InlineError kind={publishError.kind}>{text.publishFailed(publishError.message)}</InlineError>
        )}
      </div>

      <DialogFooter>
        <Button variant="secondary" disabled={submitting} data-testid="share-card-cancel" onClick={onClose}>
          {text.cancel}
        </Button>
        <Button
          variant={secretHits.length > 0 ? "danger" : "primary"}
          disabled={!canPublish}
          loading={submitting}
          data-testid="share-card-publish"
          onClick={() => void publish()}
        >
          <UploadIcon />
          {secretHits.length > 0 ? text.publishAnyway : text.publish}
        </Button>
      </DialogFooter>
    </>
  );
}
