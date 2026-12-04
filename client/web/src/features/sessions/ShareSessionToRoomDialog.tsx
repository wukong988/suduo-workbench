import type { LocalSessionShareDto, SessionDto } from "@suduo/client-contracts";
import type { AgentShareDuration, RoomDto } from "@suduo/cloud-contracts";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { knownAgentName } from "../agents/known-agents.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog as Dialog,
  AdaptiveDialogContent as DialogContent,
  AdaptiveDialogFooter as DialogFooter,
  AdaptiveDialogHeader as DialogHeader,
  AdaptiveDialogTitle as DialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  defaultRoomIdOf,
  endOfLocalDay,
  listedActiveShares,
  SHARE_SESSION_DURATIONS,
  shareableRoomsOf,
  shareExpiryLabel,
} from "./share-room.js";

export interface ShareSessionToRoomDialogProps {
  session: SessionDto;
  /** 会话所属项目的讨论列表（由 SessionRuntime 取好传入）。 */
  rooms: readonly RoomDto[];
  roomsLoading?: boolean;
  roomsError?: string | null;
  /** 需求会话关联的需求 ID，用来默认选中对应的需求讨论。 */
  requirementId?: string | null;
  /** 外部（Lark）会话关联的外部条目 ID，用来默认选中对应的外部讨论。 */
  externalItemId?: string | null;
  /** 这个会话当前的共享记录（由 SessionRuntime 取好传入）。 */
  shares: readonly LocalSessionShareDto[];
  open: boolean;
  onOpenChange(open: boolean): void;
  /** 共享或关闭共享成功后回调，让外层重新拉取共享列表。 */
  onChanged(): void;
}

/**
 * 「把会话共享到讨论」对话框（讨论与会话互通 C1、第十一节）：
 * 选讨论、改名字、选时长、告知四条说明，确认后调 shareSessionToRoom；
 * 下方列出当前已经开着的共享，每条可直接关闭。
 */
export function ShareSessionToRoomDialog({
  session,
  rooms,
  roomsLoading = false,
  roomsError = null,
  requirementId = null,
  externalItemId = null,
  shares,
  open,
  onOpenChange,
  onChanged,
}: ShareSessionToRoomDialogProps) {
  const t = useT();
  const text = t.sessions.roomShare.dialog;
  const sessionTitle = session.title || t.conversation.untitled;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" data-testid="share-room-dialog">
        <DialogHeader>
          <DialogTitle>{text.title(sessionTitle)}</DialogTitle>
        </DialogHeader>
        {open ? (
          <ShareSessionToRoomForm
            session={session}
            rooms={rooms}
            roomsLoading={roomsLoading}
            roomsError={roomsError}
            requirementId={requirementId}
            externalItemId={externalItemId}
            shares={shares}
            onClose={() => onOpenChange(false)}
            onChanged={onChanged}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ShareSessionToRoomForm({
  session,
  rooms,
  roomsLoading,
  roomsError,
  requirementId,
  externalItemId,
  shares,
  onClose,
  onChanged,
}: {
  session: SessionDto;
  rooms: readonly RoomDto[];
  roomsLoading: boolean;
  roomsError: string | null;
  requirementId: string | null;
  externalItemId: string | null;
  shares: readonly LocalSessionShareDto[];
  onClose(): void;
  onChanged(): void;
}) {
  const t = useT();
  const text = t.sessions.roomShare.dialog;
  const selectableRooms = useMemo(() => shareableRoomsOf(rooms), [rooms]);
  const roomsById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);
  const defaultRoomId = useMemo(
    () => defaultRoomIdOf(rooms, { requirementId, externalItemId }),
    [rooms, requirementId, externalItemId],
  );

  const [roomId, setRoomId] = useState<string>(defaultRoomId);
  const [name, setName] = useState<string>(session.title);
  const [duration, setDuration] = useState<AgentShareDuration>("until_closed");
  const [submitting, setSubmitting] = useState(false);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [error, setError] = useState<{ action: "share" | "close"; failure: ReturnType<typeof classifyFailure> } | null>(null);

  // 讨论列表异步到达后，若还没选中有效讨论则自动补上默认讨论。
  useEffect(() => {
    if (defaultRoomId === "") return;
    setRoomId((current) => (current !== "" && selectableRooms.some((room) => room.id === current) ? current : defaultRoomId));
  }, [defaultRoomId, selectableRooms]);

  const activeShares = useMemo(() => listedActiveShares(shares), [shares]);
  const agentName = session.agent?.displayName ?? knownAgentName(session.agentId) ?? session.agentId;

  const submit = async () => {
    if (roomId === "" || submitting) return;
    setSubmitting(true);
    setError(null);
    const trimmedName = name.trim();
    try {
      const saved = await api.shareSessionToRoom(session.id, {
        roomId,
        ...(trimmedName === "" ? {} : { name: trimmedName }),
        duration,
        ...(duration === "today" ? { expiresAt: endOfLocalDay() } : {}),
        listed: true,
      });
      const targetName = saved.roomName ?? roomsById.get(roomId)?.name ?? roomId;
      showMessage(text.shared(targetName), "success");
      onChanged();
      onClose();
    } catch (cause) {
      setError({ action: "share", failure: classifyFailure(cause) });
    } finally {
      setSubmitting(false);
    }
  };

  const closeShare = async (shareId: string) => {
    if (closingId !== null) return;
    setClosingId(shareId);
    setError(null);
    try {
      await api.closeSessionRoomShare(shareId);
      showMessage(text.closed, "success");
      onChanged();
    } catch (cause) {
      setError({ action: "close", failure: classifyFailure(cause) });
    } finally {
      setClosingId(null);
    }
  };

  return (
    <>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5 text-small">
          <label htmlFor="share-room-select" className="font-medium text-foreground">
            {text.roomLabel}
          </label>
          {roomsLoading && selectableRooms.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground" data-testid="share-room-loading">
              {text.roomsLoading}
            </p>
          ) : roomsError !== null && selectableRooms.length === 0 ? (
            <InlineError kind="upstream_unavailable">{text.roomsLoadFailed(roomsError)}</InlineError>
          ) : selectableRooms.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground" data-testid="share-room-empty">
              {text.roomsEmpty}
            </p>
          ) : (
            <Select value={roomId} onValueChange={setRoomId}>
              <SelectTrigger id="share-room-select" data-testid="share-room-select" data-room-id={roomId}>
                <SelectValue placeholder={text.roomPlaceholder} />
              </SelectTrigger>
              <SelectContent>
                {selectableRooms.map((room) => (
                  <SelectItem key={room.id} value={room.id} data-testid="share-room-option" data-room-id={room.id}>
                    {room.kind === "project_default" ? `${room.name} (${text.defaultRoomTag})` : room.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        <label className="flex flex-col gap-1.5 text-small">
          <span className="font-medium text-foreground">{text.nameLabel}</span>
          <Input
            value={name}
            maxLength={120}
            placeholder={text.namePlaceholder}
            onChange={(event) => setName(event.target.value)}
            data-testid="share-room-name"
          />
        </label>

        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1 text-small font-medium text-foreground">{text.durationLabel}</legend>
          <RadioGroup
            value={duration}
            onValueChange={(value) => setDuration(value as AgentShareDuration)}
            className="flex flex-wrap items-center gap-x-5 gap-y-2"
          >
            {SHARE_SESSION_DURATIONS.map((item) => {
              const id = `share-room-duration-${item}`;
              return (
                <label key={item} htmlFor={id} className="inline-flex cursor-pointer items-center gap-2 text-small text-foreground">
                  <RadioGroupItem id={id} value={item} data-testid="share-room-duration" data-duration={item} />
                  <span>{text.durations[item]}</span>
                </label>
              );
            })}
          </RadioGroup>
        </fieldset>

        <div className="rounded-md border border-border bg-muted/40 px-3 py-2.5 text-small text-muted-foreground" data-testid="share-room-notice">
          <p className="m-0 mb-1.5 font-medium text-foreground">{text.noticeTitle}</p>
          <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
            <li>{text.notices.permissions}</li>
            <li>{text.notices.history}</li>
            <li>{text.notices.server}</li>
            <li>{text.notices.account(agentName)}</li>
          </ul>
        </div>

        {error === null ? null : (
          <InlineError kind={error.failure.kind}>
            {error.action === "close" ? text.closeFailed(error.failure.message) : text.shareFailed(error.failure.message)}
          </InlineError>
        )}

        {activeShares.length === 0 ? null : (
          <section className="flex flex-col gap-2 border-t border-border pt-3" data-testid="share-room-active-list">
            <h3 className="m-0 text-small font-medium text-foreground">{text.activeTitle}</h3>
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {activeShares.map((share) => {
                const roomName = share.roomName ?? roomsById.get(share.roomId)?.name ?? share.roomId;
                const expiry = shareExpiryLabel(share.remote?.expiresAt ?? null, undefined, t);
                return (
                  <li
                    key={share.id}
                    className="flex items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-small"
                    data-testid="session-share-item"
                    data-share-id={share.id}
                    data-room-id={share.roomId}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">{roomName}</span>
                    <span className="shrink-0 text-caption text-subtle-foreground">{expiry}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={closingId === share.id}
                      disabled={closingId !== null && closingId !== share.id}
                      data-testid="session-share-close"
                      data-share-id={share.id}
                      onClick={() => void closeShare(share.id)}
                    >
                      {text.close}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>

      <DialogFooter>
        <Button variant="secondary" disabled={submitting} data-testid="share-room-cancel" onClick={onClose}>
          {text.cancel}
        </Button>
        <Button
          variant="primary"
          disabled={roomId === "" || selectableRooms.length === 0}
          loading={submitting}
          data-testid="share-room-confirm"
          onClick={() => void submit()}
        >
          {text.confirm}
        </Button>
      </DialogFooter>
    </>
  );
}
