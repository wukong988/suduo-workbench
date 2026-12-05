import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import type { LarkRecordDto } from "@suduo/client-contracts";
import type { ExternalItemDto } from "@suduo/cloud-contracts";
import { ChevronDownIcon, ChevronRightIcon, ExternalLinkIcon, PlayIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "@/ui/layout-tier";
import { usePageChrome } from "../../../app/shell/mobile/page-chrome.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { useT } from "../../../i18n/provider.js";
import { useOptionalSessionLauncher } from "../../../app/shell/SessionLauncher.js";
import { LocalDirectory } from "../../requirements/RequirementDetailPage.js";
import { LocalSessions } from "../../requirements/sections/LocalSessions.js";
import { AiCollabSection } from "../../requirements/sections/AiCollab.js";
import { RelatedDocs } from "../../project-knowledge/RelatedDocs.js";
import { LarkRoomButton, LarkRooms, type LarkRowRef } from "../../rooms/sections/LarkRooms.js";
import { LarkOptionChip, PriorityBadge } from "./LarkCard.js";
import { useLarkConnection } from "../connection.js";
import { LarkGate } from "../LarkGate.js";
import { AnchorFallback, LarkBoardDisconnectedNotice, LarkRecordContent } from "./LarkRecordContent.js";
import { LarkFailureState, OpenInLarkButton } from "./LarkStates.js";
import { anchorCode } from "./model.js";
import { externalBoardConfigQuery, externalItemsQuery, larkRecordQuery } from "./queries.js";

/** 详情页地址上的参数：换表后旧表的行带上它自己的 base / table（从讨论、会话打开时用）。 */
export interface LarkDetailSearch {
  base?: string;
  table?: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/u;

export function validateLarkDetailSearch(search: Record<string, unknown>): LarkDetailSearch {
  const result: LarkDetailSearch = {};
  if (typeof search["base"] === "string" && ID.test(search["base"])) result.base = search["base"];
  if (typeof search["table"] === "string" && ID.test(search["table"])) result.table = search["table"];
  return result;
}

/**
 * Lark 一行的详情页（需求 4.4）：`/p/$projectId/requirements/lark/$recordId`。内容与速览相同，排版放宽；Esc 回到看板。
 * 头部「开工」（X4，主要按钮）与「在 Lark 打开」；右栏与 SuDuo 需求详情页的属性栏同一样子：属性（分列、优先级、负责人、标签、LK-n）、
 * 本机代码目录、本机会话、AI 协作（读不到 Lark 时也照常显示）。「讨论」（X5）：头部的讨论按钮与正文里的「讨论」区块，读不到 Lark 时也照常可用（需求 4.4）。
 */
export function LarkDetailPage({ projectId, recordId, search }: { projectId: string; recordId: string; search: LarkDetailSearch }) {
  const t = useT();
  const text = t.larkBoard.peek;
  const phone = useLayoutTier() === "phone";
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const fromList = useRouterState({ select: (state) => state.location.state.fromList === true });
  const connection = useLarkConnection();
  const ready = connection.data?.kind === "signed_in";
  const config = useQuery(externalBoardConfigQuery(projectId));
  const at = search.base !== undefined && search.table !== undefined ? { baseToken: search.base, tableId: search.table } : {};
  const record = useQuery({ ...larkRecordQuery(projectId, recordId, at), enabled: ready });
  // 锚点在云端，没登录 Lark 也能读：读不到这一行时显示它的标题快照。
  const items = useQuery(externalItemsQuery(projectId));
  const baseToken = search.base ?? config.data?.board?.baseToken;
  const tableId = search.table ?? config.data?.board?.tableId;
  const anchor =
    record.data?.externalItem ??
    items.data?.items.find((item) => item.recordId === recordId && item.baseToken === baseToken && item.tableId === tableId) ??
    null;
  const tableUrl = config.data?.board?.url ?? null;
  // 项目已断开 Lark 看板（需求 4.11）：讨论、会话还挂在这一行上，打开时说明（X7 复核 M5）。
  const disconnected = config.data !== undefined && config.data.board === null;
  const openUrl = record.data?.sharedUrl ?? anchor?.url ?? tableUrl;
  const code = anchor === null ? null : anchorCode(anchor);

  const launcher = useOptionalSessionLauncher();
  const startTitle = (record.data?.title ?? anchor?.titleSnapshot ?? "").trim();
  const row: LarkRowRef = {
    projectId,
    recordId,
    ...(search.base === undefined ? {} : { baseToken: search.base }),
    ...(search.table === undefined ? {} : { tableId: search.table }),
    title: startTitle,
    anchor,
  };
  const start = () =>
    launcher?.launch({
      kind: "external",
      remoteProjectId: projectId,
      recordId,
      ...(search.base === undefined ? {} : { baseToken: search.base }),
      ...(search.table === undefined ? {} : { tableId: search.table }),
      title: startTitle,
      subject: [code, startTitle === "" ? t.larkBoard.session.untitled : startTitle].filter((part) => part !== null).join(" "),
    });

  const back = () => {
    if (fromList) {
      window.history.back();
      return;
    }
    void navigate({ to: "/p/$projectId/requirements", params: { projectId }, search: { board: "lark" } as never });
  };

  const mobileMenu = useMemo(
    () =>
      phone && openUrl !== null
        ? [
            {
              id: "open-in-lark",
              label: t.larkBoard.page.openInLark,
              icon: <ExternalLinkIcon className="size-4" aria-hidden="true" />,
              onSelect: () => {
                window.open(openUrl, "_blank", "noopener,noreferrer");
              },
            },
          ]
        : undefined,
    [openUrl, phone, t.larkBoard.page.openInLark],
  );
  usePageChrome(
    phone
      ? {
          title: code ?? t.larkBoard.source.lark,
          ...(mobileMenu === undefined ? {} : { menu: mobileMenu }),
        }
      : null,
  );

  useEffect(() => {
    if (phone) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.key !== "Escape") return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"]') !== null) return;
      back();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (phone) {
    return (
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background" data-testid="lark-detail">
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-28">
          <div className="flex flex-col gap-3">
            {record.data?.column != null || code !== null ? (
              <div className="flex flex-wrap items-center gap-2">
                {code === null ? null : (
                  <span className="font-mono text-caption text-subtle-foreground">{code}</span>
                )}
                {record.data?.column == null ? null : (
                  <LarkOptionChip option={record.data.column} className="max-w-[200px]" />
                )}
              </div>
            ) : null}

            <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
              {record.data === undefined && anchor !== null && (!ready || record.isError) ? (
                <AnchorFallback item={anchor} variant="page" />
              ) : null}
              {disconnected && record.data === undefined ? <LarkBoardDisconnectedNotice /> : null}
              <LarkGate connection={connection.data} purpose="detail">
                {record.data !== undefined ? (
                  <LarkRecordContent projectId={projectId} record={record.data} variant="page" disconnected={disconnected} />
                ) : record.isError ? (
                  disconnected && classifyFailure(record.error).code === "LARK_BOARD_NOT_CONFIGURED" ? null : (
                    <LarkFailureState error={record.error} scope="record" openUrl={tableUrl} busy={record.isFetching} onRetry={() => void record.refetch()} />
                  )
                ) : (
                  <div className="flex flex-col gap-4" aria-busy="true" aria-label={text.loading}>
                    <Skeleton className="h-8 w-3/5" />
                    <Skeleton className="h-4 w-2/5" />
                    <Skeleton className="h-24 w-full" />
                  </div>
                )}
              </LarkGate>
            </div>

            <div className="rounded-lg border border-border bg-card p-4">
              <LarkRooms row={row} />
            </div>

            {/* 本机会话单独一张卡、默认展开（同 SuDuo 需求详情；电脑详情右栏里它是常显的；手机端对等修复 F4） */}
            <section className="overflow-hidden rounded-lg border border-border bg-card" data-testid="lark-mobile-sessions-section">
              <button
                type="button"
                aria-expanded={sessionsOpen}
                onClick={() => setSessionsOpen((current) => !current)}
                className="flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="text-section font-semibold text-foreground">{t.larkBoard.session.rail.sessions}</span>
                <ChevronDownIcon
                  className={cn("ml-auto size-4 text-subtle-foreground transition-transform", sessionsOpen && "rotate-180")}
                  aria-hidden="true"
                />
              </button>
              {sessionsOpen ? (
                <div className="border-t border-border px-4 py-3">
                  <LocalSessions projectId={projectId} larkRow={{ recordId, tableId: search.table }} />
                </div>
              ) : null}
            </section>

            <section className="overflow-hidden rounded-lg border border-border bg-card">
              <button
                type="button"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((current) => !current)}
                className="flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="text-small font-semibold text-foreground">{t.larkBoard.mobile.moreInfo}</span>
                <ChevronDownIcon
                  className={cn("ml-auto size-4 text-subtle-foreground transition-transform", moreOpen && "rotate-180")}
                  aria-hidden="true"
                />
              </button>
              {moreOpen ? (
                <div className="flex flex-col gap-5 border-t border-border px-4 py-3.5">
                  <LocalDirectory projectId={projectId} />
                  {anchor === null ? null : <RelatedDocs projectId={projectId} requirementKey={anchorCode(anchor)} headingLevel={2} />}
                  {anchor === null ? null : <AiCollabSection target={{ kind: "external", externalItemId: anchor.id }} />}
                </div>
              ) : null}
            </section>
          </div>
        </div>

        {openUrl !== null || launcher !== null ? (
          <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card px-4 pt-2.5 pb-[calc(10px+var(--safe-bottom))] shadow-raised">
            <div className={cn("grid gap-2.5", openUrl !== null && launcher !== null ? "grid-cols-2" : "grid-cols-1")}>
              {openUrl === null ? null : (
                <Button asChild variant="secondary" className="min-h-11 w-full justify-center">
                  <a href={openUrl} target="_blank" rel="noreferrer noopener" data-testid="lark-open-in-lark">
                    <ExternalLinkIcon className="size-4" aria-hidden="true" />
                    {t.larkBoard.page.openInLark}
                  </a>
                </Button>
              )}
              {launcher === null ? null : (
                <Button
                  variant="primary"
                  className="min-h-11 w-full justify-center"
                  title={t.larkBoard.session.startHint}
                  disabled={launcher.launching}
                  onClick={start}
                  data-testid="lark-detail-start"
                >
                  <PlayIcon className="size-4" aria-hidden="true" />
                  {t.larkBoard.session.start}
                </Button>
              )}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden" data-testid="lark-detail">
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-4 pl-5">
        <nav aria-label={text.breadcrumb} className="flex min-w-0 items-center gap-1.5 text-small">
          <Link
            to="/p/$projectId/requirements"
            params={{ projectId }}
            search={{ board: "lark" } as never}
            className="text-muted-foreground no-underline hover:text-foreground"
            onClick={(event) => {
              if (fromList) {
                event.preventDefault();
                back();
              }
            }}
          >
            {text.requirements}
          </Link>
          <ChevronRightIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" />
          <span className="truncate text-caption text-foreground" aria-current="page">
            {code ?? t.larkBoard.source.lark}
          </span>
          {record.data?.column == null ? null : <LarkOptionChip option={record.data.column} className="ml-1 max-w-[180px]" />}
        </nav>
        <div className="flex-1" />
        <LarkRoomButton key={recordId} row={row} place="detail" />
        {openUrl === null ? null : <OpenInLarkButton url={openUrl} variant="secondary" />}
        {launcher === null ? null : (
          <Button variant="primary" title={t.larkBoard.session.startHint} disabled={launcher.launching} onClick={start} data-testid="lark-detail-start">
            <PlayIcon />
            {t.larkBoard.session.start}
          </Button>
        )}
      </header>
      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1120px] gap-10 px-8 py-6">
          <div className="flex min-w-0 flex-1 flex-col gap-6">
            {record.data === undefined && anchor !== null && (!ready || record.isError) ? <AnchorFallback item={anchor} variant="page" /> : null}
            {disconnected && record.data === undefined ? <LarkBoardDisconnectedNotice /> : null}
            <LarkGate connection={connection.data} purpose="detail">
              {record.data !== undefined ? (
                <LarkRecordContent projectId={projectId} record={record.data} variant="page" disconnected={disconnected} />
              ) : record.isError ? (
                // 已断开、又没带这一行所在的表时读不到：上面已说明「不再接 Lark 看板」，不再重复说没接。
                disconnected && classifyFailure(record.error).code === "LARK_BOARD_NOT_CONFIGURED" ? null : (
                  <LarkFailureState error={record.error} scope="record" openUrl={tableUrl} busy={record.isFetching} onRetry={() => void record.refetch()} />
                )
              ) : (
                <div className="flex flex-col gap-4" aria-busy="true" aria-label={text.loading}>
                  <Skeleton className="h-8 w-3/5" />
                  <Skeleton className="h-4 w-2/5" />
                  <Skeleton className="h-24 w-full" />
                </div>
              )}
            </LarkGate>
            <LarkRooms row={row} />
          </div>
          <LarkPropertiesRail projectId={projectId} recordId={recordId} tableId={search.table} record={record.data ?? null} anchor={anchor} />
        </div>
      </div>
    </div>
  );
}

/**
 * Lark 行详情的右栏（X4）：与 SuDuo 需求详情页的属性栏同一样子，只读（编辑去 Lark，R9）。属性来自以本人身份读到的这一行，
 * 读不到时只有短代号；本机代码目录与本机会话照常显示（需求 4.4「读不到时」）。
 */
function LarkPropertiesRail({
  projectId,
  recordId,
  tableId,
  record,
  anchor,
}: {
  projectId: string;
  recordId: string;
  tableId: string | undefined;
  record: LarkRecordDto | null;
  anchor: ExternalItemDto | null;
}) {
  const t = useT();
  const text = t.larkBoard.session.rail;
  const none = <span className="text-subtle-foreground">{text.none}</span>;
  const assignees = record?.assignee.join(t.lark.listSeparator) ?? "";
  return (
    <aside className="hidden w-[280px] shrink-0 flex-col gap-6 lg:flex" aria-label={text.label} data-testid="lark-detail-rail">
      <dl className="m-0 grid grid-cols-[72px_minmax(0,1fr)] items-center gap-x-3 gap-y-3 text-small">
        {record === null || !record.fromCurrentTable ? null : (
          <>
            <dt className="text-subtle-foreground">{text.column}</dt>
            <dd className="m-0 flex min-w-0 items-center gap-1.5" data-testid="lark-rail-column">
              {record.column === null ? (
                none
              ) : (
                <LarkOptionChip option={record.column} className="max-w-full" />
              )}
            </dd>
            <dt className="text-subtle-foreground">{text.priority}</dt>
            <dd className="m-0">{record.priority === null ? none : <PriorityBadge priority={record.priority} />}</dd>
            <dt className="text-subtle-foreground">{text.assignee}</dt>
            <dd className="m-0 flex min-w-0 items-center gap-1.5" title={assignees}>
              {record.assignee.length === 0 ? (
                none
              ) : (
                <>
                  {record.assigneeKind === "text" ? null : (
                    <Avatar size="md" aria-hidden="true">
                      <AvatarFallback name={record.assignee[0] ?? ""} />
                    </Avatar>
                  )}
                  <span className="truncate">{assignees}</span>
                </>
              )}
            </dd>
            <dt className="text-subtle-foreground">{text.tags}</dt>
            <dd className="m-0 flex min-w-0 flex-wrap gap-1">
              {record.tags.length === 0
                ? none
                : record.tags.map((tag, index) => (
                    <LarkOptionChip key={`${tag.name}-${String(index)}`} option={tag} className="max-w-[160px]" />
                  ))}
            </dd>
          </>
        )}
        <dt className="text-subtle-foreground">{text.code}</dt>
        <dd className="m-0 font-mono text-caption" data-testid="lark-rail-code">
          {anchor === null ? <span className="font-sans text-subtle-foreground">{text.noCode}</span> : anchorCode(anchor)}
        </dd>
      </dl>
      <LocalDirectory projectId={projectId} />
      {/* 知识库里这一行的文档（K4，KB5）：按 LK 编号在本机对上，只读；还没有编号时没有。 */}
      {anchor === null ? null : <RelatedDocs projectId={projectId} requirementKey={anchorCode(anchor)} headingLevel={2} />}
      <section className="flex flex-col gap-2">
        <h2 className="m-0 text-small font-semibold">{text.sessions}</h2>
        <LocalSessions projectId={projectId} larkRow={{ recordId, tableId }} />
      </section>
      {/* AI 协作（X5，需求 4.9）：这一行上的交接包、评审报告、会话快照与协作记录；还没有锚点时没有。 */}
      {anchor === null ? null : <AiCollabSection target={{ kind: "external", externalItemId: anchor.id }} />}
    </aside>
  );
}
