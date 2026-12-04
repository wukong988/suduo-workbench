import { useQueryClient } from "@tanstack/react-query";
import type { RoomShareCardDto, RoomShareCardSummaryDto } from "@suduo/cloud-contracts";
import { ChevronDownIcon, ChevronRightIcon, Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { api } from "../../../api/client.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { ConfirmDialog, InlineError } from "../../../feedback/components/index.js";
import { reportFailure } from "../../../feedback/report.js";
import { useT } from "../../../i18n/provider.js";
import { formatDateTime } from "../../../ui/format.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { showMessage } from "../../../ui/message.js";
import { RoomShareCardBody } from "../../collab/RoomShareCardBody.js";
import { formatShareCardSource } from "../../sessions/room-share-card.js";
import { patchShareCardInMessages } from "../cache.js";

/**
 * 讨论消息里的会话分享卡片（讨论与会话互通 S3 / B5 / D2 / 第十一节）：
 * - 未撤回：显示来源、标题、摘要；点击「展开」调 `getRoomShareCard` 取全文并用共用组件展示；
 *   任意项目成员可点「撤回」，确认框说明已经看过的人收不回，确认后调 `retractRoomShareCard`。
 * - 已撤回：只保留标题、分享人、「已由 X 撤回」和撤回时间。
 */
export function RoomShareCard({
  card,
  roomId,
  messageId,
}: {
  card: RoomShareCardSummaryDto;
  roomId: string;
  messageId: string;
}) {
  const t = useT();
  const sc = t.rooms.shareCard;
  const phone = useLayoutTier() === "phone";
  const queryClient = useQueryClient();

  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<RoomShareCardDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<ReturnType<typeof classifyFailure> | null>(null);
  const [retractOpen, setRetractOpen] = useState(false);
  const [retracting, setRetracting] = useState(false);
  const [localRetracted, setLocalRetracted] = useState<RoomShareCardDto | null>(null);

  // 切换成另一张卡片时重置展开与详情状态。
  useEffect(() => {
    setExpanded(false);
    setDetail(null);
    setLoading(false);
    setLoadError(null);
    setRetractOpen(false);
    setRetracting(false);
    setLocalRetracted(null);
  }, [card.id]);

  // 外部通过 SSE 收到已撤回状态或本地撤回成功后，一律按已撤回展示。
  const effective: RoomShareCardSummaryDto =
    card.retractedAt !== null
      ? card
      : localRetracted !== null && localRetracted.retractedAt !== null
        ? localRetracted
        : detail !== null && detail.retractedAt !== null
          ? detail
          : card;

  const isRetracted = effective.retractedAt !== null;

  const fetchFull = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const loaded = await api.getRoomShareCard(card.id);
      setDetail(loaded);
      if (loaded.retractedAt !== null) {
        setLocalRetracted(loaded);
        patchShareCardInMessages(queryClient, roomId, messageId, loaded);
      }
    } catch (cause) {
      setLoadError(classifyFailure(cause));
    } finally {
      setLoading(false);
    }
  };

  const toggleExpand = () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (detail === null && !loading) {
      void fetchFull();
    }
  };

  const confirmRetract = async () => {
    if (retracting) return;
    setRetracting(true);
    try {
      const retracted = await api.retractRoomShareCard(card.id);
      setLocalRetracted(retracted);
      setDetail(retracted);
      setExpanded(false);
      patchShareCardInMessages(queryClient, roomId, messageId, retracted);
      showMessage(sc.retractedToast, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: sc.retractFailed });
    } finally {
      setRetracting(false);
    }
  };

  if (isRetracted) {
    const retractedTime = effective.retractedAt === null ? "" : formatDateTime(effective.retractedAt);
    const retractedByText =
      effective.retractedBy !== null ? sc.retractedBy(effective.retractedBy.displayName) : sc.retractedFallback;
    return (
      <section
        className="mt-1.5 flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-small"
        data-testid="room-share-card"
        data-card-id={effective.id}
        data-retracted="true"
      >
        <p className="m-0 font-medium text-muted-foreground" data-testid="room-share-card-title">
          {effective.title}
        </p>
        <p className="m-0 text-caption text-subtle-foreground" data-testid="room-share-card-retracted-meta">
          {sc.sharedBy(effective.publishedBy.displayName)}
          {" · "}
          {retractedByText}
          {retractedTime === "" ? null : (
            <>
              {" · "}
              <time dateTime={effective.retractedAt ?? undefined} title={retractedTime}>
                {retractedTime}
              </time>
            </>
          )}
        </p>
      </section>
    );
  }

  return (
    <>
      <section
        className="mt-1.5 flex flex-col gap-2 rounded-md border border-border bg-card px-3 py-2.5 text-small"
        data-testid="room-share-card"
        data-card-id={effective.id}
        data-retracted="false"
      >
        <header className="flex flex-col gap-0.5">
          <p className="m-0 text-caption text-muted-foreground" data-testid="room-share-card-source">
            {formatShareCardSource(effective, t)}
          </p>
          <p className="m-0 font-semibold text-foreground" data-testid="room-share-card-title">
            {effective.title}
          </p>
        </header>

        {!expanded && effective.summary.trim() !== "" ? (
          <p
            className="m-0 break-words whitespace-pre-wrap text-small text-muted-foreground"
            data-testid="room-share-card-summary"
          >
            {effective.summary}
          </p>
        ) : null}

        {expanded ? (
          <div className="flex flex-col gap-2 border-t border-border pt-2" data-testid="room-share-card-content">
            {loading ? (
              <div className="flex items-center gap-2 py-2 text-caption text-muted-foreground">
                <Spinner size="sm" />
                <span>{sc.loading}</span>
              </div>
            ) : loadError !== null ? (
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <InlineError kind={loadError.kind}>{sc.loadFailed(loadError.message)}</InlineError>
                </div>
                <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => void fetchFull()}>
                  {sc.retry}
                </Button>
              </div>
            ) : detail !== null && detail.content !== null ? (
              <RoomShareCardBody kind={detail.kind} content={detail.content} />
            ) : null}
          </div>
        ) : null}

        <footer className={phone ? "flex items-center gap-2 pt-1" : "flex items-center justify-between gap-2 pt-0.5"}>
          <button
            type="button"
            className={
              phone
                ? "inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-muted/50 px-3 text-small font-medium text-primary-text outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                : "inline-flex items-center gap-1 rounded-xs px-1 py-0.5 text-caption font-medium text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            }
            aria-expanded={expanded}
            data-testid="room-share-card-toggle"
            onClick={toggleExpand}
          >
            {expanded ? (
              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
            )}
            <span>{expanded ? sc.collapse : sc.expand}</span>
          </button>

          <button
            type="button"
            disabled={retracting}
            className={
              phone
                ? "inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3 text-small text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                : "inline-flex items-center gap-1 rounded-xs px-1 py-0.5 text-caption text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            }
            data-testid="room-share-card-retract"
            onClick={() => setRetractOpen(true)}
          >
            <Undo2Icon className={phone ? "size-3.5" : "size-3"} aria-hidden="true" />
            <span>{sc.retract}</span>
          </button>
        </footer>
      </section>

      <ConfirmDialog
        open={retractOpen}
        onOpenChange={(open) => {
          if (!open && !retracting) setRetractOpen(false);
        }}
        title={sc.retractTitle}
        description={sc.retractDescription}
        confirmLabel={sc.retractConfirm}
        onConfirm={() => {
          setRetractOpen(false);
          void confirmRetract();
        }}
      />
    </>
  );
}
