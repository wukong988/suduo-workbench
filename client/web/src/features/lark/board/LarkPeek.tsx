import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { LarkBoardColumnDto } from "@suduo/client-contracts";
import type { ExternalItemDto } from "@suduo/cloud-contracts";
import { ChevronDownIcon, ChevronUpIcon, Maximize2Icon, PlayIcon, XIcon } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useT } from "../../../i18n/provider.js";
import { useOptionalSessionLauncher } from "../../../app/shell/SessionLauncher.js";
import { LocalSessions } from "../../requirements/sections/LocalSessions.js";
import { LarkRoomButton } from "../../rooms/sections/LarkRooms.js";
import { useLarkConnection } from "../connection.js";
import { LarkGate } from "../LarkGate.js";
import { AnchorFallback, LarkRecordContent } from "./LarkRecordContent.js";
import { LarkFailureState, OpenInLarkButton } from "./LarkStates.js";
import { LarkOptionChip } from "./LarkCard.js";
import { anchorCode } from "./model.js";
import { larkRecordQuery } from "./queries.js";

/**
 * Lark 行速览（需求 4.4，线框「Lark 行预览面板」）：看板 / 列表右侧 480px，窄于 1440px 时盖在看板上（与 SuDuo 需求速览同一做法）。
 * 头部：标题区的锚点短代号、分列值、上一条 / 下一条、打开完整页、关闭；底部「在 Lark 打开」。
 * 底部「开工」（X4，主要按钮；没登录 Lark 也能开，R27）｜「讨论」（X5：与 SuDuo 需求速览的讨论按钮同一做法）｜「在 Lark 打开」；内容下面是这一行的本机会话
 * （读不到 Lark 时也照常显示，需求 4.4）。
 */
export function LarkPeek({
  projectId,
  recordId,
  column,
  anchor,
  tableUrl,
  focusOnOpen = false,
  onClose,
  onPrev,
  onNext,
}: {
  projectId: string;
  recordId: string;
  /** 看板上这一行所在的列（读到详情前先显示）。 */
  column: LarkBoardColumnDto | null;
  anchor: ExternalItemDto | null;
  /** 表的链接：这一行没给 shared_url 时「在 Lark 打开」去表。 */
  tableUrl: string;
  focusOnOpen?: boolean;
  onClose(): void;
  onPrev: (() => void) | null;
  onNext: (() => void) | null;
}) {
  const t = useT();
  const text = t.larkBoard.peek;
  const connection = useLarkConnection();
  const ready = connection.data?.kind === "signed_in";
  const record = useQuery({ ...larkRecordQuery(projectId, recordId), enabled: ready });
  const navigate = useNavigate();
  const asideRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [recordId]);
  useEffect(() => {
    if (focusOnOpen) asideRef.current?.focus();
  }, [focusOnOpen, recordId]);

  const item = record.data?.externalItem ?? anchor;
  const code = item === null ? null : anchorCode(item);
  const columnOption = record.data?.column ?? (column?.name == null ? null : { name: column.name, color: column.color });
  const openUrl = record.data?.sharedUrl ?? tableUrl;
  const title = record.data?.title ?? null;
  const launcher = useOptionalSessionLauncher();
  const startTitle = (title ?? item?.titleSnapshot ?? "").trim();
  const start = () =>
    launcher?.launch({
      kind: "external",
      remoteProjectId: projectId,
      recordId,
      title: startTitle,
      subject: [code, startTitle === "" ? t.larkBoard.session.untitled : startTitle].filter((part) => part !== null).join(" "),
    });

  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      aria-label={title === null ? text.label : text.labelWith(title)}
      className="absolute inset-y-0 right-0 z-20 flex w-[min(480px,100%)] flex-col border-l border-border bg-card shadow-2 outline-none animate-in slide-in-from-right-4 fade-in-0 duration-150 min-[1440px]:static min-[1440px]:w-[480px] min-[1440px]:shrink-0 min-[1440px]:shadow-none"
      data-testid="lark-peek"
    >
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-3 pl-5">
        {code === null ? null : <span className="font-mono text-caption text-subtle-foreground">{code}</span>}
        {columnOption === null ? null : <LarkOptionChip option={columnOption} className="max-w-[180px]" data-testid="lark-peek-column" />}
        <div className="flex-1" />
        <NavButton label={t.requirements.peek.prev} shortcut="K" onClick={onPrev}>
          <ChevronUpIcon />
        </NavButton>
        <NavButton label={t.requirements.peek.next} shortcut="J" onClick={onNext}>
          <ChevronDownIcon />
        </NavButton>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button asChild size="icon-sm" variant="ghost">
              <Link
                to="/p/$projectId/requirements/lark/$recordId"
                params={{ projectId, recordId }}
                state={(previous) => ({ ...previous, fromList: true })}
                aria-label={t.requirements.peek.openFull}
              >
                <Maximize2Icon />
              </Link>
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t.requirements.peek.openFull}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label={t.requirements.peek.close} onClick={onClose}>
              <XIcon />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {t.requirements.peek.closeHint} <Kbd>Esc</Kbd>
          </TooltipContent>
        </Tooltip>
      </div>

      <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-5">
        {record.data === undefined && item !== null && (!ready || record.isError) ? <AnchorFallback item={item} variant="peek" /> : null}
        <LarkGate connection={connection.data} purpose="detail">
          {record.data !== undefined ? (
            <LarkRecordContent
              projectId={projectId}
              record={record.data}
              variant="peek"
              onShowAllComments={() => void navigate({ to: "/p/$projectId/requirements/lark/$recordId", params: { projectId, recordId }, state: (previous) => ({ ...previous, fromList: true }) })}
            />
          ) : record.isError ? (
            <LarkFailureState error={record.error} scope="record" openUrl={tableUrl} busy={record.isFetching} onRetry={() => void record.refetch()} />
          ) : (
            <PeekSkeleton />
          )}
        </LarkGate>
        <section className="flex flex-col gap-2" aria-label={t.larkBoard.session.rail.sessions}>
          <h3 className="m-0 text-small font-semibold">{t.larkBoard.session.rail.sessions}</h3>
          <LocalSessions projectId={projectId} larkRow={{ recordId }} limit={3} />
        </section>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-border px-5 py-3">
        {launcher === null ? null : (
          <Button variant="primary" title={t.larkBoard.session.startHint} disabled={launcher.launching} onClick={start} data-testid="lark-peek-start">
            <PlayIcon />
            {t.larkBoard.session.start}
          </Button>
        )}
        <LarkRoomButton key={recordId} row={{ projectId, recordId, title: startTitle, anchor: item }} />
        <div className="flex-1" />
        <OpenInLarkButton url={openUrl} variant="secondary" />
      </div>
    </aside>
  );
}

function NavButton({ label, shortcut, onClick, children }: { label: string; shortcut: string; onClick: (() => void) | null; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label} disabled={onClick === null} onClick={() => onClick?.()}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {label} <Kbd>{shortcut}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}

function PeekSkeleton() {
  const t = useT();
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label={t.larkBoard.peek.loading}>
      <Skeleton className="h-6 w-4/5" />
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-4 w-3/5" />
      <Skeleton className="h-20 w-full" />
    </div>
  );
}
