import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { AttentionItemDto } from "@suduo/client-contracts";
import { AlertTriangleIcon, ArrowRightIcon, CheckCircle2Icon, RefreshCwIcon } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { classifyFailure } from "../../feedback/classify.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { AttentionKindIcon, attentionKindLabel, attentionKindTone } from "./presentation.js";
import { attentionQuery } from "./queries.js";

const RAIL_CLASS = {
  warning: "bg-warning",
  danger: "bg-danger",
  primary: "bg-primary",
} as const;

const PILL_CLASS = {
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
  primary: "bg-primary-soft text-primary-text",
} as const;

/**
 * 「需要我」精简列表页（手机端适配技术设计第六节 / §7.3，原型 03）：
 * 展示服务端统一汇总的全部待处理项，点击直达对应会话或讨论；电脑上访问 `/attention` 也可正常查看。
 */
export function AttentionPage() {
  const t = useT();
  const text = t.myWork.attention.page;
  const navigate = useNavigate();
  const attention = useQuery(attentionQuery);
  const items = attention.data?.items ?? [];
  const count = attention.data?.count ?? items.length;
  const isFetching = attention.isFetching;
  const refetch = attention.refetch;

  const primaryAction = useMemo(
    () => ({
      label: text.refresh,
      icon: (
        <RefreshCwIcon
          className={cn("size-4", isFetching && "animate-spin motion-reduce:animate-none")}
          aria-hidden="true"
        />
      ),
      onClick: () => {
        void refetch();
      },
    }),
    [text.refresh, isFetching, refetch],
  );

  usePageChrome({
    title: count > 0 ? text.titleWithCount(count) : text.title,
    primaryAction,
  });

  const errorMessage =
    attention.isError && attention.data === undefined ? classifyFailure(attention.error).message : null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background" data-testid="attention-page">
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-8 py-6 max-md:gap-3 max-md:px-4 max-md:py-4">
        <header className="flex items-center gap-3 max-md:hidden">
          <h1 className="m-0 flex-1 text-page font-semibold text-foreground">
            {count > 0 ? text.titleWithCount(count) : text.title}
          </h1>
          <Button size="sm" variant="ghost" onClick={() => void refetch()} data-testid="attention-refresh">
            <RefreshCwIcon
              className={cn("size-4", isFetching && "animate-spin motion-reduce:animate-none")}
              aria-hidden="true"
            />
            {text.refresh}
          </Button>
        </header>

        <p className="m-0 text-small text-muted-foreground">{text.intro}</p>

        {attention.isPending && attention.data === undefined ? (
          <div className="flex flex-col gap-2.5" role="status" aria-busy="true" aria-label={t.myWork.loading}>
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-24 w-full rounded-lg" />
          </div>
        ) : errorMessage !== null ? (
          <div
            className="flex items-center gap-2 rounded-md bg-danger-soft px-3.5 py-2.5 text-small text-foreground"
            role="alert"
            data-testid="attention-error"
          >
            <AlertTriangleIcon className="size-4 shrink-0 text-danger" aria-hidden="true" />
            <span className="flex-1">{t.myWork.unavailable(text.unavailableLabel, errorMessage)}</span>
            <Button size="sm" variant="ghost" onClick={() => void refetch()}>
              {t.myWork.retry}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card px-6 py-12 text-center"
            data-testid="attention-empty"
          >
            <CheckCircle2Icon className="size-8 text-success" aria-hidden="true" />
            <p className="m-0 text-body font-medium text-foreground">{text.empty}</p>
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2.5 p-0" data-testid="attention-list">
            {items.map((item) => (
              <AttentionCard
                key={item.id}
                item={item}
                onOpen={(url) => void navigate({ href: url })}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function AttentionCard({ item, onOpen }: { item: AttentionItemDto; onOpen(url: string): void }) {
  const t = useT();
  const tone = attentionKindTone(item.kind);
  const kindLabel = attentionKindLabel(item.kind, t);

  return (
    <li>
      <button
        type="button"
        data-testid="attention-item"
        data-kind={item.kind}
        data-item-id={item.id}
        onClick={() => onOpen(item.url)}
        className="group relative flex min-h-11 w-full flex-col gap-1.5 overflow-hidden rounded-lg border border-border bg-card py-3.5 pr-4 pl-4.5 text-left shadow-raised outline-none transition-colors hover:border-border-strong active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-[3px]", RAIL_CLASS[tone])} />

        <div className="flex w-full items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-xs px-2 py-0.5 text-caption font-medium",
              PILL_CLASS[tone],
            )}
          >
            <AttentionKindIcon kind={item.kind} className="size-3.5 text-current" />
            {kindLabel}
          </span>
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground">
            {formatRelativeTime(item.createdAt)}
          </span>
        </div>

        <span className="text-body font-semibold text-foreground">{item.title}</span>

        {item.summary.trim() !== "" ? (
          <span className="line-clamp-2 text-small text-muted-foreground">{item.summary}</span>
        ) : null}

        <span className="mt-0.5 inline-flex items-center gap-1 self-end text-small font-medium text-primary-text">
          {t.myWork.attention.handleAction}
          <ArrowRightIcon
            className="size-3.5 transition-transform group-hover:translate-x-0.5"
            aria-hidden="true"
          />
        </span>
      </button>
    </li>
  );
}
