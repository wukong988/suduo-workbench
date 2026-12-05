import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { LarkBoardDto, LarkBoardRecordDto } from "@suduo/client-contracts";
import type { ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ColumnsIcon,
  ExternalLinkIcon,
  InboxIcon,
  LayersIcon,
  ListIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { requestProjectAction } from "../../../app/shell/shell-actions.js";
import { usePageChrome } from "../../../app/shell/mobile/page-chrome.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { EmptyState } from "../../../feedback/components/index.js";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "@/ui/layout-tier";
import { useT } from "../../../i18n/provider.js";
import type { RequirementsSearch, RequirementsView } from "../../requirements/RequirementsPage.js";
import { larkKeys, useLarkConnection } from "../connection.js";
import { LarkGate } from "../LarkGate.js";
import { BoardSourceSwitch } from "./BoardSourceSwitch.js";
import { LarkBoardView, LarkListView } from "./LarkBoardViews.js";
import { LarkOptionChip } from "./LarkCard.js";
import { LarkPeek } from "./LarkPeek.js";
import { LARK_CONNECTION_CODES, LarkFailureState, LarkStateBlock, OpenInLarkButton } from "./LarkStates.js";
import {
  anchorIndex,
  columnLabel,
  filterRecords,
  groupByColumn,
  hasFilters,
  LARK_PRIORITY_NONE,
  discussionMarkers,
  sessionMarkers,
  tagOptions,
  updatedLabel,
  type LarkBoardSearch,
} from "./model.js";
import { externalItemsQuery, larkBoardQuery, useRefreshLarkBoard } from "./queries.js";
import { projectRoomsQuery } from "../../rooms/queries.js";
import { allSessionsQuery, flattenSessions } from "../../sessions/session-list.js";

type Search = RequirementsSearch & LarkBoardSearch;
type SearchPatch = { [K in keyof Search]?: Search[K] | undefined };

const VIEW_KEY = "suduo.requirements.view";

function readStoredView(): RequirementsView {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "list" ? "list" : "board";
  } catch {
    return "board";
  }
}

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
  );
}

function overlayOpen(): boolean {
  return document.querySelector('[role="dialog"][data-state="open"], [role="menu"], [role="listbox"][data-state="open"]') !== null;
}

/**
 * 需求页 · Lark 看板（需求 4.3，线框「需求页 · Lark 看板」）：只读的看板 / 列表 + 右侧速览，数据以本人身份实时读 Lark（每 60 秒刷新、可手动刷新）。
 * 搜索与筛选（分列、优先级、模块 / 标签）在本机做；可按 Lark 的某个视图读。编辑、拖动、新建都去 Lark（R9）。
 * 键盘：/ 搜索，J K（或 ↑↓）移动，←→ 换列，Enter 打开速览，Esc 关闭速览。没有 C 新建与 1–7 改状态。
 */
export function LarkRequirementsPage({ projectId, config }: { projectId: string; config: ProjectExternalBoardDto }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.larkBoard;
  const search = useSearch({ strict: false }) as Search;
  const navigate = useNavigate();
  const connection = useLarkConnection();
  const ready = connection.data?.kind === "signed_in";

  const setSearch = useCallback(
    (patch: SearchPatch, options: { replace?: boolean } = {}) => {
      void navigate({
        to: "/p/$projectId/requirements",
        params: { projectId },
        search: (previous: Search) => {
          const next: Record<string, unknown> = { ...previous, ...patch };
          for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
          return next as Search;
        },
        replace: options.replace ?? true,
      });
    },
    [navigate, projectId],
  );

  // 手机档强制列表视图，不覆盖电脑上存的视图偏好。
  const view: RequirementsView = phone ? "list" : (search.view ?? readStoredView());
  const setView = (next: RequirementsView) => {
    try {
      window.localStorage.setItem(VIEW_KEY, next);
    } catch {
      // 记不住视图偏好不影响使用。
    }
    setSearch({ view: next });
  };

  const board = useQuery({ ...larkBoardQuery(projectId, search.lview), enabled: ready });
  // 锚点在云端，不用 Lark 登录也能读（卡片的 LK-n、速览读不到 Lark 时的标题快照）。
  const items = useQuery(externalItemsQuery(projectId));
  const { refresh, refreshing } = useRefreshLarkBoard(projectId, search.lview);
  const data = board.data;
  const anchors = useMemo(() => anchorIndex(items.data?.items, config.baseToken, config.tableId), [items.data, config.baseToken, config.tableId]);
  // 卡片上的「会话进行中」（X4）：本机这个项目的会话里挂在这张表的行上、正在跑的。逐页取全（X7 复核 L4：排在第一页之后的也算）。
  const localSessions = useQuery(allSessionsQuery("active", projectId));
  const markers = useMemo(() => sessionMarkers(flattenSessions(localSessions.data), config.tableId), [localSessions.data, config.tableId]);
  // 卡片上的讨论未读（X5）：项目的讨论列表（侧栏同一份缓存，实时推送随时写进来）里挂在这张表的行上的。
  const rooms = useQuery(projectRoomsQuery(projectId));
  const discussions = useMemo(
    () => discussionMarkers(rooms.data?.items, anchors, { baseToken: config.baseToken, tableId: config.tableId }),
    [rooms.data, anchors, config.baseToken, config.tableId],
  );

  // ---------- 搜索（本机筛选，输入防抖后写进地址；与 SuDuo 看板同一写法） ----------
  const [query, setQuery] = useState(search.q ?? "");
  const [composing, setComposing] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  // 自己写进地址的值回流时不覆盖输入框；地址从别处变了（回退、点链接）才同步回输入框。
  const written = useRef(search.q);
  useEffect(() => {
    if (search.q === written.current) return;
    written.current = search.q;
    setQuery(search.q ?? "");
  }, [search.q]);
  useEffect(() => {
    if (composing) return undefined; // 拼音输入的中间态不筛选。
    const trimmed = query.trim();
    if (trimmed === (search.q ?? "")) return undefined;
    const timer = window.setTimeout(() => {
      const next = trimmed === "" ? undefined : trimmed;
      written.current = next;
      setSearch({ q: next });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query, composing, search.q, setSearch]);
  const clearAll = () => {
    setQuery("");
    written.current = undefined;
    setSearch({ q: undefined, col: undefined, pri: undefined, tag: undefined });
  };
  // 筛选用的是已经稳定的搜索词（拼音组字时不算）。
  const activeQuery = composing ? (search.q ?? "") : query;

  const filters = useMemo(
    () => ({ query: activeQuery, column: search.col, priorities: search.pri, tags: search.tag }),
    [activeQuery, search.col, search.pri, search.tag],
  );
  const filtered = hasFilters(filters);
  const visible = useMemo(() => (data === undefined ? [] : filterRecords(data.records, filters)), [data, filters]);
  const columns = useMemo(
    () => (data === undefined ? [] : search.col === undefined ? data.columns : data.columns.filter((column) => column.key === search.col)),
    [data, search.col],
  );
  const groups = useMemo(() => groupByColumn(columns, visible), [columns, visible]);

  // ---------- 选中与速览 ----------
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const [focusPeek, setFocusPeek] = useState(false);
  const peekId = search.lark ?? null;
  const openPeek = useCallback(
    (record: LarkBoardRecordDto) => {
      setSelectedId(record.recordId);
      setFocusPeek(!window.matchMedia("(min-width: 1440px)").matches);
      setSearch({ lark: record.recordId });
    },
    [setSearch],
  );
  const closePeek = useCallback(() => {
    const id = peekId;
    setSearch({ lark: undefined });
    if (id !== null) {
      window.requestAnimationFrame(() => viewRef.current?.querySelector<HTMLElement>(`[data-lark-record-id="${CSS.escape(id)}"]`)?.focus());
    }
  }, [peekId, setSearch]);

  const openDetail = useCallback(
    (record: LarkBoardRecordDto) => {
      void navigate({
        to: "/p/$projectId/requirements/lark/$recordId",
        params: { projectId, recordId: record.recordId },
        state: { fromList: true },
      });
    },
    [navigate, projectId],
  );

  // 手机上没有速览：带 ?lark= 的分享链接直接换成这条记录的详情页（手机端对等修复 F4）。
  useEffect(() => {
    if (!phone || search.lark === undefined) return;
    void navigate({
      to: "/p/$projectId/requirements/lark/$recordId",
      params: { projectId, recordId: search.lark },
      replace: true,
    });
  }, [phone, search.lark, navigate, projectId]);

  const elements = () => Array.from(viewRef.current?.querySelectorAll<HTMLElement>("[data-lark-record-id]") ?? []);
  const neighbour = (id: string | null, delta: 1 | -1): HTMLElement | null => {
    const list = elements();
    if (list.length === 0) return null;
    const index = id === null ? -1 : list.findIndex((element) => element.dataset["larkRecordId"] === id);
    if (index === -1) return delta === 1 ? (list[0] ?? null) : null;
    return list[index + delta] ?? null;
  };
  const moveTo = (element: HTMLElement | null) => {
    if (element === null) return;
    element.focus();
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const id = element.dataset["larkRecordId"];
    if (search.lark !== undefined && id !== undefined) {
      setFocusPeek(false);
      setSearch({ lark: id });
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if (isTyping(event.target) || overlayOpen()) return;
      const key = event.key;
      if (key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (key === "Escape" && search.lark !== undefined) {
        event.preventDefault();
        closePeek();
        return;
      }
      const focusedId = document.activeElement instanceof HTMLElement ? (document.activeElement.dataset["larkRecordId"] ?? null) : null;
      const anchor = focusedId ?? peekId ?? selectedId;
      if (key === "j" || key === "J" || key === "ArrowDown") {
        event.preventDefault();
        moveTo(neighbour(anchor, 1));
        return;
      }
      if (key === "k" || key === "K" || key === "ArrowUp") {
        event.preventDefault();
        moveTo(neighbour(anchor, -1));
        return;
      }
      if ((key === "ArrowLeft" || key === "ArrowRight") && view === "board" && focusedId !== null) {
        event.preventDefault();
        moveTo(sideways(viewRef.current, focusedId, key === "ArrowLeft" ? -1 : 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const peekNeighbour = (delta: 1 | -1) => {
    const element = neighbour(peekId, delta);
    return element === null ? null : () => moveTo(element);
  };

  // 「x 分钟前更新」每 30 秒走一次。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setNow(Date.now()), [data?.fetchedAt]);

  const tableUrl = data?.source.url ?? config.url;
  const peekRecord = peekId === null ? undefined : data?.records.find((record) => record.recordId === peekId);
  const peekColumn = peekRecord === undefined ? null : (data?.columns.find((column) => column.key === peekRecord.column) ?? null);

  // 各分列在当前其余筛选下的数量，供手机档顶部分列标签展示。
  const columnCounts = useMemo(() => {
    if (data === undefined) return { all: 0, byColumn: new Map<string, number>() };
    const withoutColumn = filterRecords(data.records, { query: activeQuery, priorities: search.pri, tags: search.tag });
    const byColumn = new Map<string, number>();
    for (const record of withoutColumn) {
      byColumn.set(record.column, (byColumn.get(record.column) ?? 0) + 1);
    }
    return { all: withoutColumn.length, byColumn };
  }, [activeQuery, data, search.pri, search.tag]);

  const mobileMenu = useMemo(
    () =>
      phone
        ? [
            {
              id: "lark-refresh",
              label: text.page.refresh,
              icon: <RefreshCwIcon className="size-4" aria-hidden="true" />,
              disabled: !ready || refreshing,
              onSelect: () => {
                void refresh();
              },
            },
            {
              id: "lark-open",
              label: text.page.openInLark,
              icon: <ExternalLinkIcon className="size-4" aria-hidden="true" />,
              onSelect: () => {
                window.open(tableUrl, "_blank", "noopener,noreferrer");
              },
            },
            // 同电脑顶栏的「在 Lark 里新建」与「⋯ › 项目设置」（手机端对等修复 F4）。
            {
              id: "lark-create",
              label: text.page.createInLark,
              icon: <PlusIcon className="size-4" aria-hidden="true" />,
              onSelect: () => {
                window.open(tableUrl, "_blank", "noopener,noreferrer");
              },
            },
            {
              id: "lark-project-settings",
              label: t.requirements.page.projectSettings,
              icon: <SettingsIcon className="size-4" aria-hidden="true" />,
              onSelect: () => requestProjectAction("manage", { tab: "board" }),
            },
          ]
        : undefined,
    [phone, ready, refresh, refreshing, tableUrl, text.page.openInLark, text.page.refresh, text.page.createInLark, t.requirements.page.projectSettings],
  );

  usePageChrome({
    title: t.shell.nav.requirements,
    // 电脑顶栏右侧的「来源表 · 更新于」在手机上放副标题。
    ...(phone ? { subtitle: `${text.page.sourceLine(data?.source.tableName ?? config.tableName)}${data === undefined ? "" : ` · ${updatedLabel(data.fetchedAt, now, t)}`}` } : {}),
    ...(mobileMenu === undefined ? {} : { menu: mobileMenu }),
  });

  return (
    <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden" data-testid="lark-requirements-page">
      {phone ? (
        <div className="flex shrink-0 items-center border-b border-border bg-card px-4 py-2 empty:hidden">
          <BoardSourceSwitch projectId={projectId} className="w-full" />
        </div>
      ) : (
        <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-border pr-4 pl-5">
          <h1 className="m-0 text-section font-semibold">{t.requirements.page.title}</h1>
          <BoardSourceSwitch projectId={projectId} />
          {data === undefined ? null : <span className="text-caption text-subtle-foreground">{t.requirements.page.total(visible.length, false)}</span>}
          <SegmentedControl
            className="ml-2"
            size="sm"
            aria-label={t.requirements.page.view}
            data-testid="lark-view-switch"
            value={view}
            onValueChange={setView}
            options={[
              { value: "board", label: t.requirements.page.viewBoard, icon: <ColumnsIcon className="size-3.5" /> },
              { value: "list", label: t.requirements.page.viewList, icon: <ListIcon className="size-3.5" /> },
            ]}
          />
          <div className="flex-1" />
          <span className="min-w-0 truncate text-caption text-subtle-foreground" data-testid="lark-source-line" title={config.tableName}>
            {text.page.sourceLine(data?.source.tableName ?? config.tableName)}
            {data === undefined ? null : ` · ${updatedLabel(data.fetchedAt, now, t)}`}
          </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label={text.page.refresh}
                disabled={!ready}
                loading={refreshing}
                onClick={() => void refresh()}
                data-testid="lark-refresh"
              >
                {refreshing ? null : <RefreshCwIcon />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{text.page.refresh}</TooltipContent>
          </Tooltip>
          <Button asChild variant="secondary" size="sm">
            <a href={tableUrl} target="_blank" rel="noreferrer noopener" data-testid="lark-open-table">
              <ExternalLinkIcon />
              {text.page.openInLark}
            </a>
          </Button>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button asChild variant="secondary" size="sm">
                <a href={tableUrl} target="_blank" rel="noreferrer noopener" data-testid="lark-create">
                  <PlusIcon />
                  {text.page.createInLark}
                </a>
              </Button>
            </TooltipTrigger>
            <TooltipContent className="max-w-64">{text.page.createInLarkHint}</TooltipContent>
          </Tooltip>
          <AdaptiveMenu modal={false}>
            <AdaptiveMenuTrigger asChild>
              <Button size="icon" variant="ghost" aria-label={t.requirements.page.moreActions}>
                <MoreHorizontalIcon />
              </Button>
            </AdaptiveMenuTrigger>
            <AdaptiveMenuContent align="end" className="w-48">
              <AdaptiveMenuItem onSelect={() => requestProjectAction("manage", { tab: "board" })}>
                <SettingsIcon />
                {t.requirements.page.projectSettings}
              </AdaptiveMenuItem>
            </AdaptiveMenuContent>
          </AdaptiveMenu>
        </header>
      )}

      {/* 没登录等空态在剩余区域里居中；可用时工具栏与看板照常铺满（缺权限的提示横幅不被拉高）。 */}
      <div className="flex min-h-0 flex-1 flex-col justify-center">
        <LarkGate connection={connection.data} purpose="board">
          {phone ? (
            <>
              {/* 页内搜索（同电脑的搜索框，写进 ?q=；手机端对等修复 F4） */}
              <div className="shrink-0 border-b border-border bg-card px-4 py-2">
                <label className="relative flex w-full items-center">
                  <span className="sr-only">{text.page.searchLabel}</span>
                  <SearchIcon className="pointer-events-none absolute left-3 size-4 text-subtle-foreground" aria-hidden="true" />
                  <Input
                    type="search"
                    className="h-11 pr-11 pl-9 text-[16px]"
                    placeholder={text.page.searchPlaceholder}
                    value={query}
                    data-testid="lark-mobile-search"
                    onChange={(event) => setQuery(event.target.value)}
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={() => setComposing(false)}
                  />
                  {query === "" ? null : (
                    <button
                      type="button"
                      aria-label={t.requirements.page.clearSearch}
                      className="absolute right-0 inline-flex size-11 items-center justify-center rounded-sm text-subtle-foreground active:bg-muted"
                      onClick={() => setQuery("")}
                    >
                      <XIcon className="size-4" />
                    </button>
                  )}
                </label>
              </div>
              {data === undefined ? null : (
                <div
                  role="tablist"
                  aria-label={text.mobile.columnTabsLabel}
                  data-testid="lark-mobile-column-tabs"
                  className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-card px-4 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  <LarkColumnTab
                    active={search.col === undefined}
                    data-column="all"
                    onClick={() => setSearch({ col: undefined })}
                  >
                    <span>{text.mobile.allColumnsTab}</span>
                    <span className="font-mono text-caption opacity-80">{columnCounts.all}</span>
                  </LarkColumnTab>
                  {data.columns.map((column) => {
                    const count = columnCounts.byColumn.get(column.key) ?? 0;
                    return (
                      <LarkColumnTab
                        key={column.key}
                        active={search.col === column.key}
                        data-column={column.key}
                        onClick={() => setSearch({ col: search.col === column.key ? undefined : column.key })}
                      >
                        <span>{columnLabel(column, t)}</span>
                        {count > 0 ? <span className="font-mono text-caption opacity-80">{count}</span> : null}
                      </LarkColumnTab>
                    );
                  })}
                </div>
              )}
              {data === undefined ? null : (
                <div
                  data-testid="lark-mobile-filters"
                  className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-background px-4 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  <BoardFilters board={data} search={search} setSearch={setSearch} phone />
                  <ViewMenu board={data} onChange={(lview) => setSearch({ lview, lark: undefined })} phone />
                  {filtered ? (
                    <button
                      type="button"
                      className="inline-flex min-h-11 shrink-0 items-center px-2 text-caption font-medium text-primary-text outline-none"
                      onClick={clearAll}
                    >
                      {t.requirements.page.clearFilters}
                    </button>
                  ) : null}
                </div>
              )}
            </>
          ) : (
            <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border pr-4 pl-5">
              <label className="relative flex w-62 items-center">
                <span className="sr-only">{text.page.searchLabel}</span>
                <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground" aria-hidden="true" />
                <Input
                  ref={searchRef}
                  className="h-7 pr-7 pl-8"
                  placeholder={text.page.searchPlaceholder}
                  value={query}
                  data-testid="lark-search"
                  onChange={(event) => setQuery(event.target.value)}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={() => setComposing(false)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                      setQuery("");
                      event.currentTarget.blur();
                    }
                  }}
                />
                {query === "" ? (
                  <Kbd className="pointer-events-none absolute right-2">/</Kbd>
                ) : (
                  <button
                    type="button"
                    aria-label={t.requirements.page.clearSearch}
                    className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-xs text-subtle-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => setQuery("")}
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </label>
              {data === undefined ? null : <BoardFilters board={data} search={search} setSearch={setSearch} />}
              {filtered ? (
                <Button size="sm" variant="ghost" onClick={clearAll}>
                  {t.requirements.page.clearFilters}
                </Button>
              ) : null}
              {data === undefined ? null : <ViewMenu board={data} onChange={(lview) => setSearch({ lview, lark: undefined })} />}
            </div>
          )}

          {data !== undefined && board.isError ? (
            <RefreshFailed error={board.error} busy={board.isFetching || refreshing} onRetry={() => void refresh()} />
          ) : null}
          {data === undefined ? null : (
            <BoardNotices board={data} onFixMapping={() => requestProjectAction("manage", { tab: "board" })} onAllRows={() => setSearch({ lview: "", lark: undefined })} />
          )}

          <div ref={viewRef} className="relative flex min-h-0 flex-1">
            {data === undefined ? (
              board.isError ? (
                <div className="flex flex-1 items-center justify-center">
                  <LarkFailureState error={board.error} scope="board" openUrl={tableUrl} busy={board.isFetching} onRetry={() => void board.refetch()} />
                </div>
              ) : (
                <BoardSkeleton />
              )
            ) : data.records.length === 0 ? (
              <div className="flex flex-1 items-center justify-center bg-background">
                <LarkStateBlock
                  state="empty"
                  icon={<InboxIcon />}
                  title={text.states.emptyTitle}
                  description={text.states.emptyDescription}
                  action={<OpenInLarkButton url={tableUrl} />}
                />
              </div>
            ) : filtered && visible.length === 0 ? (
              <div className="flex flex-1 items-center justify-center bg-background">
                <EmptyState
                  size="page"
                  title={search.q === undefined ? t.requirements.noResult.filteredTitle : t.requirements.noResult.searchTitle(search.q)}
                  description={t.requirements.noResult.filteredDescription}
                  action={{ label: t.requirements.page.clearFilters, onClick: clearAll }}
                />
              </div>
            ) : view === "board" ? (
              <LarkBoardView
                columns={columns}
                groups={groups}
                anchors={anchors}
                assigneeKind={data?.assigneeKind}
                markers={markers}
                discussions={discussions}
                selectedId={peekId ?? selectedId}
                filtered={filtered}
                onSelect={(record) => setSelectedId(record.recordId)}
                onOpen={openPeek}
              />
            ) : (
              <LarkListView
                columns={columns}
                groups={groups}
                anchors={anchors}
                assigneeKind={data?.assigneeKind}
                markers={markers}
                discussions={discussions}
                selectedId={phone ? selectedId : peekId ?? selectedId}
                filtered={filtered}
                singleColumnMode={phone && search.col !== undefined}
                onSelect={(record) => setSelectedId(record.recordId)}
                onOpen={phone ? openDetail : openPeek}
              />
            )}
            {phone || peekId === null ? null : (
              <LarkPeek
                key="lark-peek"
                projectId={projectId}
                recordId={peekId}
                column={peekColumn}
                anchor={anchors.get(peekId) ?? null}
                tableUrl={tableUrl}
                focusOnOpen={focusPeek}
                onClose={closePeek}
                onPrev={peekNeighbour(-1)}
                onNext={peekNeighbour(1)}
              />
            )}
          </div>
        </LarkGate>
      </div>
    </div>
  );
}

/**
 * 已有内容、但这次从 Lark 刷新失败（权限被收回、连不上、登录过期……）：保留上次读到的内容，横幅说明原因并可重试（告知，不清空）。
 * 连接状态类的错误顺带重取连接状态，由 LarkGate 接手。
 */
function RefreshFailed({ error, busy, onRetry }: { error: unknown; busy: boolean; onRetry(): void }) {
  const t = useT();
  const queryClient = useQueryClient();
  const failure = classifyFailure(error);
  const code = failure.code ?? "";
  useEffect(() => {
    if (LARK_CONNECTION_CODES.has(code)) void queryClient.invalidateQueries({ queryKey: larkKeys.connection });
  }, [code, queryClient]);
  return (
    <div className="border-b border-border px-5 py-2">
      <Banner
        tone="warning"
        data-testid="lark-refresh-failed"
        actions={
          <Button size="sm" variant="ghost" loading={busy} onClick={onRetry}>
            {t.feedback.retry}
          </Button>
        }
      >
        {t.larkBoard.states.refreshFailed(failure.message)}
      </Banner>
    </div>
  );
}

/** 截断、字段对不上时的横幅（需求 11.2：只说明，不挡）。 */
function BoardNotices({ board, onFixMapping, onAllRows }: { board: LarkBoardDto; onFixMapping(): void; onAllRows(): void }) {
  const text = useT().larkBoard.states;
  if (!board.truncated && board.mappingIssues.length === 0 && board.viewMissing === null) return null;
  // 视图找不到：接入时选的 → 去项目设置重选；地址上带的 → 回到全部行。
  const configuredMissing = board.viewMissing !== null && board.viewMissing === board.source.configuredViewId;
  return (
    <div className="flex flex-col gap-2 border-b border-border px-5 py-2">
      {board.viewMissing === null ? null : (
        <Banner
          tone="warning"
          data-testid="lark-view-missing"
          actions={
            <Button size="sm" variant="ghost" onClick={configuredMissing ? onFixMapping : onAllRows}>
              {configuredMissing ? text.fixMapping : text.allRowsAction}
            </Button>
          }
        >
          {text.viewMissing}
        </Banner>
      )}
      {board.truncated ? (
        <Banner tone="info" data-testid="lark-truncated">
          {text.truncated}
        </Banner>
      ) : null}
      {board.mappingIssues.length === 0 ? null : (
        <Banner
          tone="warning"
          data-testid="lark-mapping-issues"
          actions={
            <Button size="sm" variant="ghost" onClick={onFixMapping}>
              {text.fixMapping}
            </Button>
          }
        >
          {text.mappingIssues(board.mappingIssues.length)}
        </Banner>
      )}
    </div>
  );
}

function LarkColumnTab({
  active,
  children,
  ...props
}: { active: boolean; children: ReactNode } & ComponentProps<"button">) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-testid="lark-column-tab"
      className="inline-flex min-h-11 shrink-0 items-center py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      {...props}
    >
      <span
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-full border px-3.5 text-small font-medium whitespace-nowrap transition-colors",
          active
            ? "border-foreground bg-foreground text-card"
            : "border-border bg-card text-muted-foreground active:bg-muted",
        )}
      >
        {children}
      </span>
    </button>
  );
}

function BoardFilters({
  board,
  search,
  setSearch,
  phone = false,
}: {
  board: LarkBoardDto;
  search: Search;
  setSearch(patch: SearchPatch): void;
  phone?: boolean;
}) {
  const t = useT();
  const text = t.larkBoard.filter;
  const priorityField = board.fields.find((field) => field.id === board.mapping.priority);
  const priorityOptions = [...(priorityField?.options ?? []), { name: LARK_PRIORITY_NONE, color: null }];
  const tags = tagOptions(board.records);
  const selectedPriorities = search.pri ?? [];
  const selectedTags = search.tag ?? [];
  const toggle = (list: readonly string[], value: string) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
  const priorityLabel = (name: string) => (name === LARK_PRIORITY_NONE ? text.noPriority : name);
  const activeColumn = board.columns.find((column) => column.key === search.col);
  return (
    <>
      {phone ? null : (
        <AdaptiveMenu modal={false}>
          <AdaptiveMenuTrigger asChild>
            <FilterChip active={search.col !== undefined} data-testid="lark-filter-column">
              {activeColumn === undefined ? (
                <>
                  <PlusIcon className="size-3.5" />
                  {text.column}
                </>
              ) : (
                text.columnValue(columnLabel(activeColumn, t))
              )}
            </FilterChip>
          </AdaptiveMenuTrigger>
          <AdaptiveMenuContent align="start" title={text.column} className="max-h-80 w-52 overflow-y-auto">
            {board.columns.map((column) => (
              <AdaptiveMenuItem key={column.key} onSelect={() => setSearch({ col: search.col === column.key ? undefined : column.key })}>
                <span className="flex min-w-0 flex-1">
                  {column.name === null ? <span className="truncate">{columnLabel(column, t)}</span> : <LarkOptionChip option={{ name: column.name, color: column.color }} />}
                </span>
                {search.col === column.key ? <CheckIcon className="size-4 text-primary-text!" /> : null}
              </AdaptiveMenuItem>
            ))}
            {search.col === undefined ? null : (
              <>
                <AdaptiveMenuSeparator />
                <AdaptiveMenuItem onSelect={() => setSearch({ col: undefined })}>{text.allColumns}</AdaptiveMenuItem>
              </>
            )}
          </AdaptiveMenuContent>
        </AdaptiveMenu>
      )}

      {priorityField === undefined ? null : (
        <AdaptiveMenu modal={false}>
          <AdaptiveMenuTrigger asChild>
            <FilterChip active={selectedPriorities.length > 0} phone={phone} data-testid="lark-filter-priority">
              {selectedPriorities.length === 0 ? (
                <>
                  {phone ? null : <PlusIcon className="size-3.5" />}
                  {text.priority}
                  {phone ? <ChevronDownIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" /> : null}
                </>
              ) : (
                <>
                  {text.priorityValue(selectedPriorities.map(priorityLabel))}
                  {phone ? <ChevronDownIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" /> : null}
                </>
              )}
            </FilterChip>
          </AdaptiveMenuTrigger>
          <AdaptiveMenuContent align="start" title={text.priority} className="max-h-80 w-48 overflow-y-auto">
            {priorityOptions.map(({ name, color }) => (
              <AdaptiveMenuItem
                key={name}
                onSelect={(event) => {
                  event.preventDefault();
                  const next = toggle(selectedPriorities, name);
                  setSearch({ pri: next.length === 0 ? undefined : next });
                }}
              >
                <span className="flex min-w-0 flex-1">
                  {name === LARK_PRIORITY_NONE ? <span className="truncate">{priorityLabel(name)}</span> : <LarkOptionChip option={{ name, color }} />}
                </span>
                {selectedPriorities.includes(name) ? <CheckIcon className="size-4 text-primary-text!" /> : null}
              </AdaptiveMenuItem>
            ))}
            {selectedPriorities.length === 0 ? null : (
              <>
                <AdaptiveMenuSeparator />
                <AdaptiveMenuItem onSelect={() => setSearch({ pri: undefined })}>{text.anyPriority}</AdaptiveMenuItem>
              </>
            )}
          </AdaptiveMenuContent>
        </AdaptiveMenu>
      )}

      {tags.length === 0 ? null : (
        <AdaptiveMenu modal={false}>
          <AdaptiveMenuTrigger asChild>
            <FilterChip active={selectedTags.length > 0} phone={phone} data-testid="lark-filter-tags">
              {selectedTags.length === 0 ? (
                <>
                  {phone ? null : <PlusIcon className="size-3.5" />}
                  {text.tags}
                  {phone ? <ChevronDownIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" /> : null}
                </>
              ) : (
                <>
                  {text.tagsValue(selectedTags)}
                  {phone ? <ChevronDownIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" /> : null}
                </>
              )}
            </FilterChip>
          </AdaptiveMenuTrigger>
          <AdaptiveMenuContent align="start" title={text.tags} className="max-h-80 w-52 overflow-y-auto">
            {tags.map((tag) => (
              <AdaptiveMenuItem
                key={tag.name}
                onSelect={(event) => {
                  event.preventDefault();
                  const next = toggle(selectedTags, tag.name);
                  setSearch({ tag: next.length === 0 ? undefined : next });
                }}
              >
                <span className="flex min-w-0 flex-1">
                  <LarkOptionChip option={tag} />
                </span>
                {selectedTags.includes(tag.name) ? <CheckIcon className="size-4 text-primary-text!" /> : null}
              </AdaptiveMenuItem>
            ))}
            {selectedTags.length === 0 ? null : (
              <>
                <AdaptiveMenuSeparator />
                <AdaptiveMenuItem onSelect={() => setSearch({ tag: undefined })}>{text.anyTag}</AdaptiveMenuItem>
              </>
            )}
          </AdaptiveMenuContent>
        </AdaptiveMenu>
      )}
    </>
  );
}

/** 按 Lark 的哪个视图读（`lview`；缺省是接入时选的视图）。 */
function ViewMenu({
  board,
  onChange,
  phone = false,
}: {
  board: LarkBoardDto;
  onChange(value: string | undefined): void;
  phone?: boolean;
}) {
  const t = useT();
  const text = t.larkBoard.filter;
  const current = board.source.viewId;
  const currentName = current === null ? text.allRows : (board.views.find((view) => view.id === current)?.name ?? current);
  const pick = (viewId: string | null) => onChange(viewId === board.source.configuredViewId ? undefined : (viewId ?? ""));
  return (
    <AdaptiveMenu modal={false}>
      <AdaptiveMenuTrigger asChild>
        {phone ? (
          <FilterChip active={false} phone data-testid="lark-view-menu" title={text.view}>
            <LayersIcon className="size-3.5" aria-hidden="true" />
            <span>{current === null ? currentName : text.viewValue(currentName)}</span>
            <ChevronDownIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" />
          </FilterChip>
        ) : (
          <Button size="sm" variant="ghost" className="ml-auto" data-testid="lark-view-menu" title={text.view}>
            <LayersIcon className="size-3.5" />
            {current === null ? currentName : text.viewValue(currentName)}
          </Button>
        )}
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="end" title={text.view} className="max-h-80 w-60 overflow-y-auto">
        <AdaptiveMenuItem onSelect={() => pick(null)}>
          <span className="flex-1 truncate">
            {text.allRows}
            {board.source.configuredViewId === null ? ` ${text.configuredView}` : ""}
          </span>
          {current === null ? <CheckIcon className="size-4 text-primary-text!" /> : null}
        </AdaptiveMenuItem>
        <AdaptiveMenuSeparator />
        {board.views.map((view) => (
          <AdaptiveMenuItem key={view.id} onSelect={() => pick(view.id)}>
            <span className="flex-1 truncate">
              {view.name}
              {view.id === board.source.configuredViewId ? ` ${text.configuredView}` : ""}
            </span>
            {current === view.id ? <CheckIcon className="size-4 text-primary-text!" /> : null}
          </AdaptiveMenuItem>
        ))}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}

function FilterChip({
  active,
  phone = false,
  children,
  ...props
}: { active: boolean; phone?: boolean; children: ReactNode } & ComponentProps<"button">) {
  if (phone) {
    return (
      <button
        type="button"
        className="inline-flex min-h-11 shrink-0 items-center py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        {...props}
      >
        <span
          className={cn(
            "inline-flex h-8 max-w-64 items-center gap-1 truncate rounded-md border px-2.5 text-caption font-medium whitespace-nowrap",
            active
              ? "border-transparent bg-primary-soft text-primary-text"
              : "border-border bg-card text-foreground active:bg-muted",
          )}
        >
          {children}
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-7 max-w-64 items-center gap-1.5 truncate rounded-sm border px-2.5 text-caption font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-transparent bg-primary-soft text-primary-text"
          : "border-dashed border-border-strong text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
      {...props}
    >
      {children}
    </button>
  );
}

/** 看板里 ←/→：移到相邻列里同一高度的卡片（该列较短时取最后一张）。 */
function sideways(root: HTMLElement | null, id: string, delta: 1 | -1): HTMLElement | null {
  if (root === null) return null;
  const columns = Array.from(root.querySelectorAll<HTMLElement>("[data-lark-column]"));
  const cards = (column: HTMLElement) => Array.from(column.querySelectorAll<HTMLElement>("[data-lark-record-id]"));
  const from = columns.findIndex((column) => cards(column).some((card) => card.dataset["larkRecordId"] === id));
  if (from === -1) return null;
  const row = cards(columns[from]!).findIndex((card) => card.dataset["larkRecordId"] === id);
  for (let index = from + delta; index >= 0 && index < columns.length; index += delta) {
    const target = cards(columns[index]!);
    if (target.length > 0) return target[Math.min(row, target.length - 1)] ?? null;
  }
  return null;
}

function BoardSkeleton() {
  const t = useT();
  return (
    <div className="flex flex-1 items-start gap-3 bg-background px-5 py-4" aria-busy="true" aria-label={t.larkBoard.page.loading}>
      {[0, 1, 2].map((column) => (
        <div key={column} className="flex w-[272px] shrink-0 flex-col gap-2">
          <Skeleton className="h-5 w-24" />
          <div className="flex flex-col gap-2 rounded-md border border-border bg-card px-3 py-2.5">
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-4 w-4/5" />
          </div>
          <div className="flex flex-col gap-2 rounded-md border border-border bg-card px-3 py-2.5">
            <Skeleton className="h-3 w-10" />
            <Skeleton className="h-4 w-3/5" />
          </div>
        </div>
      ))}
    </div>
  );
}
