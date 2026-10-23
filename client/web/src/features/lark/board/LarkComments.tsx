import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LarkCommentAuthorDto, LarkCommentDto, LarkCommentReplyDto } from "@suduo/client-contracts";
import { ChevronRightIcon, ExternalLinkIcon, KeyRoundIcon, MessageSquareIcon, RefreshCwIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { api } from "../../../api/client.js";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { larkKeys, useLarkConnection } from "../connection.js";
import { LarkReloginButton } from "../LarkLoginDialog.js";
import { LARK_CONNECTION_CODES } from "./LarkStates.js";
import { larkRecordCommentsQuery } from "./queries.js";

/**
 * 这一行的 Lark 评论（Lark 行评论需求 4.3，速览、详情页、会话右栏共用）：只看——写评论用「在 Lark 里评论」去 Lark（R2）。
 * 未解决的按时间先后，已解决的折叠在最后；`limit` 给了时只显示最近几条未解决的，下面「查看全部 N 条」（onShowAll）。
 * 缺「查看评论」权限时说明怎么开通、给「重新登录」；其余读不到的情况说明原因、可重试，不影响这一行别的内容。
 */
/**
 * 会话页的部分外壳与测试不包 QueryClientProvider（同 LarkSessionBanner）：没有时不显示评论区，不抛错（独立复核低-11）。
 */
export function LarkComments(props: LarkCommentsProps) {
  const client = useContext(QueryClientContext);
  return client === undefined ? null : <LarkCommentsSection {...props} />;
}

interface LarkCommentsProps {
  projectId: string;
  recordId: string;
  /** 换表前旧表的行带上它自己的 base / table。 */
  baseToken?: string | undefined;
  tableId?: string | undefined;
  /** 「在 Lark 里评论」打开这一行（Lark 没给链接时不显示）。 */
  openUrl: string | null;
  limit?: number;
  onShowAll?: () => void;
  className?: string;
}

function LarkCommentsSection({
  projectId,
  recordId,
  baseToken,
  tableId,
  openUrl,
  limit,
  onShowAll,
  className,
}: LarkCommentsProps) {
  const t = useT();
  const text = t.larkBoard.comments;
  const queryClient = useQueryClient();
  const connection = useLarkConnection();
  const at = { baseToken, tableId };
  const query = useQuery(larkRecordCommentsQuery(projectId, recordId, at));
  const [refreshing, setRefreshing] = useState(false);
  const [showSolved, setShowSolved] = useState(false);
  const failure = query.isError ? classifyFailure(query.error) : null;
  const code = failure?.code ?? "";
  useEffect(() => {
    // 登录状态变了（没登录、过期、应用有问题）：重取连接状态，外面的 LarkGate 接手。
    if (LARK_CONNECTION_CODES.has(code)) void queryClient.invalidateQueries({ queryKey: larkKeys.connection });
  }, [code, queryClient]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await queryClient.fetchQuery({
        ...larkRecordCommentsQuery(projectId, recordId, at),
        queryFn: () =>
          api.larkRecordComments(projectId, recordId, {
            refresh: true,
            ...(baseToken === undefined ? {} : { baseToken }),
            ...(tableId === undefined ? {} : { tableId }),
          }),
        staleTime: 0,
      });
    } catch {
      // 错误已在查询状态里。
    } finally {
      setRefreshing(false);
    }
  };

  // 缺「查看评论」：Lark 说缺权限，或读不到且登录时就没授予这项（需求 D5：讲清怎么开通）。
  const scopeMissing =
    query.data === undefined &&
    query.isError &&
    ((code === "LARK_PERMISSION" && failure?.details?.["reason"] === "scope") ||
      (connection.data?.kind === "signed_in" && connection.data.missingScopes.includes("docs:document.comment:read")));
  const comments = query.data?.comments ?? [];
  const open = comments.filter((comment) => !comment.solved);
  const solved = comments.filter((comment) => comment.solved);
  const shownOpen = limit === undefined ? open : open.slice(-limit);
  const hiddenCount = limit === undefined ? 0 : comments.length - shownOpen.length;

  return (
    <section className={cn("flex flex-col gap-2.5", className)} aria-label={text.title} data-testid="lark-comments">
      <div className="flex items-center gap-2">
        <h3 className="m-0 flex-1 text-small font-semibold">
          {text.title}
          {query.data === undefined || comments.length === 0 ? null : <span className="ml-1.5 font-normal text-subtle-foreground">{text.count(comments.length)}</span>}
        </h3>
        <Button size="icon-sm" variant="ghost" aria-label={text.refresh} title={text.refresh} loading={refreshing} onClick={() => void refresh()} data-testid="lark-comments-refresh">
          <RefreshCwIcon />
        </Button>
        {openUrl === null ? null : (
          <Button size="sm" variant="ghost" asChild data-testid="lark-comments-open">
            <a href={openUrl} target="_blank" rel="noreferrer noopener">
              {text.commentInLark}
              <ExternalLinkIcon />
            </a>
          </Button>
        )}
      </div>
      {query.isPending ? (
        <div role="status" className="flex flex-col gap-2" aria-busy="true" aria-label={text.loading}>
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : scopeMissing ? (
        <div className="flex flex-col items-start gap-2 rounded-md border border-border px-3 py-2.5" data-testid="lark-comments-scope">
          <span className="flex items-center gap-2 text-small font-medium text-foreground">
            <KeyRoundIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
            {text.scopeTitle}
          </span>
          <span className="text-caption text-muted-foreground">{text.scopeDescription}</span>
          <div className="flex flex-wrap items-center gap-2">
            {connection.data?.app == null ? null : (
              <Button size="sm" variant="ghost" asChild>
                <a href={connection.data.app.consoleUrl} target="_blank" rel="noreferrer noopener">
                  {t.lark.gate.openConsole}
                  <ExternalLinkIcon />
                </a>
              </Button>
            )}
            <LarkReloginButton size="sm" />
          </div>
        </div>
      ) : query.isError && query.data === undefined ? (
        <RegionError kind={failure!.kind} message={text.loadFailed(failure!.message)} busy={query.isFetching} onRetry={() => void query.refetch()} />
      ) : comments.length === 0 && (query.data?.unattributed ?? 0) > 0 ? (
        // 认不出属于哪一行的评论：不说成「没有评论」（独立复核中-2）。
        <p className="m-0 text-caption text-muted-foreground" data-testid="lark-comments-unattributed">{text.unattributedOnly(query.data!.unattributed)}</p>
      ) : comments.length === 0 ? (
        <p className="m-0 text-caption text-subtle-foreground" data-testid="lark-comments-empty">{text.empty}</p>
      ) : (
        <>
          {shownOpen.length === 0 ? null : (
            <ol className="m-0 flex list-none flex-col gap-3 p-0" data-testid="lark-comment-list">
              {shownOpen.map((comment) => (
                <CommentItem key={comment.id} comment={comment} />
              ))}
            </ol>
          )}
          {limit !== undefined && hiddenCount > 0 && onShowAll !== undefined ? (
            <Button size="sm" variant="ghost" className="-ml-2 self-start" onClick={onShowAll} data-testid="lark-comments-show-all">
              {text.showAll(comments.length)}
            </Button>
          ) : null}
          {limit === undefined && solved.length > 0 ? (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className="inline-flex w-fit items-center gap-1 rounded-xs text-caption text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                aria-expanded={showSolved}
                onClick={() => setShowSolved((value) => !value)}
                data-testid="lark-comments-solved-toggle"
              >
                <ChevronRightIcon className={cn("size-3.5 transition-transform duration-(--dur-fast)", showSolved && "rotate-90")} aria-hidden="true" />
                {text.solved(solved.length)}
              </button>
              {showSolved ? (
                <ol className="m-0 flex list-none flex-col gap-3 p-0 opacity-80" data-testid="lark-comment-solved-list">
                  {solved.map((comment) => (
                    <CommentItem key={comment.id} comment={comment} />
                  ))}
                </ol>
              ) : null}
            </div>
          ) : null}
          {(query.data?.unattributed ?? 0) > 0 ? (
            <p className="m-0 text-caption text-subtle-foreground" data-testid="lark-comments-unattributed">{text.unattributed(query.data!.unattributed)}</p>
          ) : null}
          {query.data?.namesAvailable === false ? <p className="m-0 text-caption text-subtle-foreground">{text.namesUnavailable}</p> : null}
          {query.data?.truncated === true ? <p className="m-0 text-caption text-subtle-foreground">{text.truncated}</p> : null}
        </>
      )}
    </section>
  );
}

/** 一条评论：第一条回复是正文，其余回复缩进在下面。 */
function CommentItem({ comment }: { comment: LarkCommentDto }) {
  const t = useT();
  const [first, ...replies] = comment.replies;
  return (
    <li className="flex flex-col gap-2" data-testid="lark-comment" data-comment-id={comment.id} data-solved={comment.solved ? "true" : "false"}>
      {first === undefined ? null : <ReplyItem reply={first} solved={comment.solved} />}
      {replies.length === 0 ? null : (
        <ol className="m-0 ml-8 flex list-none flex-col gap-2 border-l border-border p-0 pl-3" aria-label={t.larkBoard.comments.repliesLabel}>
          {replies.map((reply) => (
            <ReplyItem key={reply.id} reply={reply} solved={false} />
          ))}
        </ol>
      )}
    </li>
  );
}

function ReplyItem({ reply, solved }: { reply: LarkCommentReplyDto; solved: boolean }) {
  const t = useT();
  const text = t.larkBoard.comments;
  const name = authorName(reply.author, text);
  return (
    <div className="flex gap-2.5 text-small" data-testid="lark-comment-reply">
      <Avatar size="md" aria-hidden="true" className="mt-px">
        <AvatarFallback name={reply.author.name ?? text.someone} />
      </Avatar>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-x-1.5 text-caption">
          <strong className="text-small font-semibold text-foreground">{name}</strong>
          {reply.createdAt === null ? null : (
            <time className="text-subtle-foreground" dateTime={reply.createdAt} title={formatDateTime(reply.createdAt)}>
              {formatRelativeTime(reply.createdAt)}
            </time>
          )}
          {solved ? <span className="rounded-xs bg-muted px-1 text-muted-foreground">{text.solvedBadge}</span> : null}
        </span>
        <p className="m-0 text-body break-words whitespace-pre-wrap">
          {reply.segments.map((segment, index) =>
            segment.type === "text" ? (
              <span key={index}>{segment.text}</span>
            ) : segment.type === "link" ? (
              // 只把 http(s) 链接做成可点的（纵深防御，独立复核低-12）；其他协议原样显示文字。
              /^https?:\/\//iu.test(segment.url) ? (
                <a key={index} href={segment.url} target="_blank" rel="noreferrer noopener" className="text-primary-text no-underline hover:underline">
                  {segment.url}
                </a>
              ) : (
                <span key={index}>{segment.url}</span>
              )
            ) : (
              <span key={index} className="font-medium text-primary-text">
                @{segment.name ?? text.someone}
              </span>
            ),
          )}
          {reply.hasImages ? <span className="ml-1 text-muted-foreground">{text.image}</span> : null}
          {reply.segments.length === 0 && !reply.hasImages ? <MessageSquareIcon className="inline size-3.5 text-subtle-foreground" aria-hidden="true" /> : null}
        </p>
      </div>
    </div>
  );
}

function authorName(author: LarkCommentAuthorDto, text: { someone: string; you: string; me(name: string): string }): string {
  if (author.isMe) return author.name === null ? text.you : text.me(author.name);
  return author.name ?? text.someone;
}
