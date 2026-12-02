import type { LocalSessionShareDto } from "@suduo/client-contracts";
import { ChevronDownIcon, ChevronRightIcon, Share2Icon } from "lucide-react";
import { useState } from "react";
import { useT } from "../../i18n/provider.js";
import { Button } from "@/components/ui/button";
import { listedActiveShares, shareExpiryLabel } from "./share-room.js";

/**
 * 会话页顶部共享横幅（讨论与会话互通 C1、第十一节）：
 * - 只有 active 且 listed=true 的共享才显示；不列出的（主人一次性 @ 用）不显示；
 * - 单个共享：一行显示「已共享到讨论「X」· 直到你关闭 / 到 HH:mm · [关闭共享]」；
 * - 多个共享：合成一行「已共享到 N 个讨论」，点开展开列表，每条均可单独关闭。
 */
export function SessionRoomShareBanner({
  shares,
  onCloseShare,
  now,
}: {
  shares: readonly LocalSessionShareDto[];
  onCloseShare(shareId: string): Promise<void> | void;
  /** 测试注入当前时间，用于格式化到期时间。 */
  now?: Date;
}) {
  const t = useT();
  const text = t.sessions.roomShare.banner;
  const active = listedActiveShares(shares);
  const [expanded, setExpanded] = useState(false);
  const [closingId, setClosingId] = useState<string | null>(null);

  if (active.length === 0) return null;

  const handleClose = (shareId: string) => {
    if (closingId !== null) return;
    setClosingId(shareId);
    void Promise.resolve(onCloseShare(shareId)).finally(() => {
      setClosingId((current) => (current === shareId ? null : current));
    });
  };

  if (active.length === 1) {
    const share = active[0]!;
    const roomName = share.roomName ?? share.roomId;
    const expiry = shareExpiryLabel(share.remote?.expiresAt ?? null, now, t);
    return (
      <div
        className="flex flex-wrap items-center gap-2 border-b border-border bg-primary-soft px-4 py-1.5 text-small text-foreground"
        role="status"
        data-testid="session-share-banner"
        data-share-count="1"
      >
        <Share2Icon className="size-3.5 shrink-0 text-primary-text" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{text.single(roomName, expiry)}</span>
        <Button
          size="sm"
          variant="secondary"
          loading={closingId === share.id}
          data-testid="session-share-banner-close"
          data-share-id={share.id}
          onClick={() => handleClose(share.id)}
        >
          {text.close}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="flex flex-col border-b border-border bg-primary-soft text-small text-foreground"
      role="status"
      data-testid="session-share-banner"
      data-share-count={String(active.length)}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 px-4 py-1.5 text-left outline-none hover:bg-primary-soft/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        aria-expanded={expanded}
        aria-label={expanded ? text.collapseList : text.expandList}
        data-testid="session-share-banner-toggle"
        onClick={() => setExpanded((current) => !current)}
      >
        <Share2Icon className="size-3.5 shrink-0 text-primary-text" aria-hidden="true" />
        <span className="min-w-0 flex-1 font-medium">{text.multiple(active.length)}</span>
        {expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        )}
      </button>
      {expanded ? (
        <ul
          className="m-0 flex list-none flex-col gap-1 border-t border-border/60 px-4 py-2"
          data-testid="session-share-banner-list"
        >
          {active.map((share) => {
            const roomName = share.roomName ?? share.roomId;
            const expiry = shareExpiryLabel(share.remote?.expiresAt ?? null, now, t);
            return (
              <li
                key={share.id}
                className="flex items-center gap-2 text-small"
                data-testid="session-share-banner-item"
                data-share-id={share.id}
                data-room-id={share.roomId}
              >
                <span className="min-w-0 flex-1 truncate">{text.single(roomName, expiry)}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={closingId === share.id}
                  disabled={closingId !== null && closingId !== share.id}
                  data-testid="session-share-banner-close"
                  data-share-id={share.id}
                  onClick={() => handleClose(share.id)}
                >
                  {text.close}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
