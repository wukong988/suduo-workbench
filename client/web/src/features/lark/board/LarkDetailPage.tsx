import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { useEffect } from "react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "../../../i18n/provider.js";
import { useLarkConnection } from "../connection.js";
import { LarkGate } from "../LarkGate.js";
import { AnchorFallback, LarkRecordContent } from "./LarkRecordContent.js";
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
 * 「开工」「讨论」「本机会话」随 X4 / X5 加进来；现在只有「在 Lark 打开」。
 */
export function LarkDetailPage({ projectId, recordId, search }: { projectId: string; recordId: string; search: LarkDetailSearch }) {
  const t = useT();
  const text = t.larkBoard.peek;
  const navigate = useNavigate();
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
  const openUrl = record.data?.sharedUrl ?? anchor?.url ?? tableUrl;
  const code = anchor === null ? null : anchorCode(anchor);

  const back = () => {
    if (fromList) {
      window.history.back();
      return;
    }
    void navigate({ to: "/p/$projectId/requirements", params: { projectId }, search: { board: "lark" } as never });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.key !== "Escape") return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"]') !== null) return;
      back();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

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
          {record.data?.column == null ? null : (
            <Badge variant="neutral" className="ml-1 max-w-[180px]">
              <span className="truncate">{record.data.column.name}</span>
            </Badge>
          )}
        </nav>
        <div className="flex-1" />
        {/* X4 / X5：「开工」「讨论」放在这里。 */}
        {openUrl === null ? null : <OpenInLarkButton url={openUrl} variant="secondary" />}
      </header>
      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[880px] flex-col gap-6 px-8 py-6">
          {record.data === undefined && anchor !== null && (!ready || record.isError) ? <AnchorFallback item={anchor} variant="page" /> : null}
          <LarkGate connection={connection.data} purpose="detail">
            {record.data !== undefined ? (
              <LarkRecordContent record={record.data} variant="page" />
            ) : record.isError ? (
              <LarkFailureState error={record.error} scope="record" openUrl={tableUrl} busy={record.isFetching} onRetry={() => void record.refetch()} />
            ) : (
              <div className="flex flex-col gap-4" aria-busy="true" aria-label={text.loading}>
                <Skeleton className="h-8 w-3/5" />
                <Skeleton className="h-4 w-2/5" />
                <Skeleton className="h-24 w-full" />
              </div>
            )}
          </LarkGate>
        </div>
      </div>
    </div>
  );
}
