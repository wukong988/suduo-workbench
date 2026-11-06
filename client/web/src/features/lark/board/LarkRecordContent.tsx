import { useInfiniteQuery } from "@tanstack/react-query";
import type { LarkCellDto, LarkRecordDto, LarkRecordLinkDto } from "@suduo/client-contracts";
import { agentKindName, type ChangeProposalActivityDto, type ExternalItemActivityEntryDto, type ExternalItemDto } from "@suduo/cloud-contracts";
import { ExternalLinkIcon, FileTextIcon, LinkIcon, TableIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import type { Messages } from "../../../i18n/messages/index.js";
import { useT } from "../../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { UserAvatar } from "../../requirements/components/UserAvatar.js";
import { LarkOptionChip, PriorityBadge } from "./LarkCard.js";
import { LarkComments } from "./LarkComments.js";
import { anchorCode, formatLarkDate } from "./model.js";
import { externalItemActivityQuery } from "./queries.js";

/** 分段文字超过这么多字或行就先收起。 */
const SECTION_COLLAPSE_CHARS = 480;
const SECTION_COLLAPSE_LINES = 8;

/**
 * Lark 一行的内容（需求 4.4，速览与详情页共用）：对应上的字段（优先级、负责人、模块 / 标签）、分段文字（纯文本，过长可展开）、
 * 链接（Lark 文档用文档图标，其余用链接图标，新标签页打开）；旧表的行按 Lark 原字段名逐个显示并注明；最后是「SuDuo 动态」。
 * 然后是这一行的 Lark 评论（Lark 行评论需求 4.3，只看）。SuDuo 的评论、附件、状态 / 负责人 / 优先级菜单不显示（SuDuo 里只看不改）。
 * `disconnected`：项目已断开 Lark 看板（需求 4.11）——注明「这个项目已不再接 Lark 看板」，而不是「来自之前接的表」（X7 复核 M5）。
 * `variant`：peek 速览（评论、动态只显示最近 3 条）；page 详情页（宽屏时字段在右栏）；panel 会话右栏「需求」标签
 * （会话右栏需求完整内容 4.2：标题小一号，字段、评论、动态全部显示）。
 */
export function LarkRecordContent({
  projectId,
  record,
  variant,
  disconnected = false,
  onShowAllComments,
}: {
  projectId: string;
  record: LarkRecordDto;
  variant: "peek" | "page" | "panel";
  disconnected?: boolean;
  /** 速览里评论只显示最近 3 条，「查看全部」去详情页。 */
  onShowAllComments?: () => void;
}) {
  const t = useT();
  const text = t.larkBoard.peek;
  const title = record.title.trim() === "" ? t.larkBoard.card.untitled : record.title;
  return (
    <>
      {variant === "panel" ? (
        <h2 className="m-0 text-section font-semibold break-words" data-testid="lark-record-title">{title}</h2>
      ) : variant === "peek" ? (
        <h2 className="m-0 text-page font-semibold break-words" data-testid="lark-record-title">{title}</h2>
      ) : (
        <h1 className="m-0 text-display font-semibold break-words" data-testid="lark-record-title">{title}</h1>
      )}
      {disconnected ? (
        <LarkBoardDisconnectedNotice />
      ) : record.fromCurrentTable ? null : (
        <Banner tone="info" title={text.oldTable} data-testid="lark-old-table">
          {text.oldTableDescription}
        </Banner>
      )}
      {/* 详情页宽屏时右栏已有这些属性（X4），这里只在窄屏显示（同 SuDuo 需求详情的 CompactProperties）。 */}
      {record.fromCurrentTable ? <MappedFields record={record} className={variant === "page" ? "lg:hidden" : undefined} /> : null}
      {record.sections.map((section) => (
        <section key={section.fieldId} className="flex flex-col gap-1.5" data-testid="lark-section">
          <h3 className="m-0 text-small font-semibold">{section.name}</h3>
          <SectionText text={section.text} />
        </section>
      ))}
      {record.links.length === 0 && record.fromCurrentTable ? null : (
        <section className="flex flex-col gap-1.5">
          <h3 className="m-0 text-small font-semibold">{text.links}</h3>
          {record.links.length === 0 ? <p className="m-0 text-caption text-subtle-foreground">{text.noLinks}</p> : <LinkList links={record.links} />}
        </section>
      )}
      {record.fromCurrentTable ? null : (
        <section className="flex flex-col gap-1.5">
          <h3 className="m-0 text-small font-semibold">{text.allFields}</h3>
          <dl className="m-0 grid grid-cols-[minmax(72px,auto)_minmax(0,1fr)] gap-x-3 gap-y-2 text-small" data-testid="lark-raw-fields">
            {record.fields.map((field) => (
              <div key={field.id} className="contents">
                <dt className="max-w-[160px] truncate text-subtle-foreground" title={field.name}>{field.name}</dt>
                <dd className="m-0 min-w-0">
                  <LarkCellView cell={field.cell} />
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {/* 这一行的 Lark 评论（Lark 行评论需求 4.3）：只看，评论去 Lark 里写。 */}
      <LarkComments
        projectId={projectId}
        recordId={record.recordId}
        baseToken={record.baseToken}
        tableId={record.tableId}
        openUrl={record.sharedUrl}
        {...(variant === "peek" ? { limit: 3 } : {})}
        {...(onShowAllComments === undefined ? {} : { onShowAll: onShowAllComments })}
      />
      <section className="flex flex-col gap-2.5">
        <h3 className="m-0 text-small font-semibold">{text.activity}</h3>
        {/* 「讨论」在速览底部的按钮与详情页的「讨论」区块，「AI 协作」在详情页右栏（X5，与 SuDuo 需求同一位置）；本机会话在速览底部与详情页右栏（X4）。 */}
        {record.externalItem === null ? (
          <p className="m-0 text-caption text-subtle-foreground" data-testid="lark-activity-empty">{text.activityEmpty}</p>
        ) : (
          <LarkActivityFeed externalItemId={record.externalItem.id} {...(variant === "peek" ? { limit: 3 } : {})} />
        )}
      </section>
    </>
  );
}

/** 项目已断开 Lark 看板（需求 4.11）：挂在这一行上的讨论、会话照常可用，只说明（ADR-0004：告知不拒绝）。 */
export function LarkBoardDisconnectedNotice() {
  const t = useT();
  return (
    <Banner tone="info" title={t.larkBoard.peek.boardDisconnected} data-testid="lark-board-disconnected">
      {t.larkBoard.peek.boardDisconnectedDescription}
    </Banner>
  );
}

function MappedFields({ record, className }: { record: LarkRecordDto; className?: string | undefined }) {
  const t = useT();
  const text = t.larkBoard.peek.field;
  if (record.priority === null && record.assignee.length === 0 && record.tags.length === 0) return null;
  return (
    <dl className={cn("m-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-small", className)} data-testid="lark-mapped-fields">
      {record.priority === null ? null : (
        <>
          <dt className="text-subtle-foreground">{text.priority}</dt>
          <dd className="m-0">
            <PriorityBadge priority={record.priority} />
          </dd>
        </>
      )}
      {record.assignee.length === 0 ? null : (
        <>
          <dt className="text-subtle-foreground">{text.assignee}</dt>
          <dd className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1">
            {record.assignee.map((name, index) => (
              <span key={`${name}-${String(index)}`} className="inline-flex items-center gap-1.5">
                {record.assigneeKind === "text" ? null : (
                  <Avatar size="md" aria-hidden="true">
                    <AvatarFallback name={name} />
                  </Avatar>
                )}
                {name}
              </span>
            ))}
          </dd>
        </>
      )}
      {record.tags.length === 0 ? null : (
        <>
          <dt className="text-subtle-foreground">{text.tags}</dt>
          <dd className="m-0 flex flex-wrap gap-1">
            {record.tags.map((tag, index) => (
              <LarkOptionChip key={`${tag.name}-${String(index)}`} option={tag} />
            ))}
          </dd>
        </>
      )}
    </dl>
  );
}

/** 分段文字：纯文本保留换行；太长先收起，可展开。 */
function SectionText({ text }: { text: string }) {
  const t = useT();
  const long = text.length > SECTION_COLLAPSE_CHARS || text.split("\n").length > SECTION_COLLAPSE_LINES;
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-start gap-1">
      <p className={cn("m-0 w-full text-body break-words whitespace-pre-wrap", long && !open && "line-clamp-6")}>{text}</p>
      {long ? (
        <Button size="sm" variant="ghost" className="-ml-2" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? t.larkBoard.peek.showLess : t.larkBoard.peek.showMore}
        </Button>
      ) : null}
    </div>
  );
}

function LinkList({ links }: { links: readonly LarkRecordLinkDto[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="lark-links">
      {links.map((link, index) => {
        const Icon = link.target === "lark_doc" || link.target === "lark_wiki" ? FileTextIcon : link.target === "lark_base" ? TableIcon : LinkIcon;
        return (
          <li key={`${link.url}-${String(index)}`} className="min-w-0">
            <a
              href={link.url}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex max-w-full items-center gap-1.5 text-small text-primary-text no-underline hover:underline"
              title={link.url}
              data-link-target={link.target}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{link.text}</span>
              {link.fieldName === "" || link.fieldName === link.text ? null : (
                <span className="shrink-0 text-caption text-subtle-foreground">{link.fieldName}</span>
              )}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/** 一个单元格的可读显示（旧表的行、接入预览）。 */
export function LarkCellView({ cell, clamp = false }: { cell: LarkCellDto; clamp?: boolean }) {
  const t = useT();
  switch (cell.kind) {
    case "select":
      return (
        <span className="inline-flex flex-wrap gap-1">
          {(cell.options ?? []).map((option, index) => (
            <LarkOptionChip key={`${option.name}-${String(index)}`} option={option} />
          ))}
        </span>
      );
    case "date":
      return <time dateTime={cell.iso}>{cell.iso === undefined ? cell.text : formatLarkDate(cell.iso, cell.format, (iso) => formatDateTime(iso))}</time>;
    case "checkbox":
      return <span>{t.larkBoard.peek.checked}</span>;
    case "url":
      return (
        <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
          {(cell.links ?? []).map((link, index) => (
            <a key={`${link.url}-${String(index)}`} href={link.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-primary-text no-underline hover:underline">
              {link.text}
              <ExternalLinkIcon className="size-3" aria-hidden="true" />
            </a>
          ))}
        </span>
      );
    default:
      return <span className={cn("break-words whitespace-pre-wrap", clamp && "line-clamp-2")}>{cell.text}</span>;
  }
}

/** SuDuo 动态（需求 4.4：谁在 SuDuo 里对这一行做过什么，含写入记录），最新在前。`limit`：速览里只显示最近几条；不给时全部显示，可加载更多。 */
export function LarkActivityFeed({ externalItemId, limit }: { externalItemId: string; limit?: number }) {
  const t = useT();
  const text = t.larkBoard.peek;
  const query = useInfiniteQuery(externalItemActivityQuery(externalItemId));
  const entries = useMemo(() => {
    const all = activityEntries(query.data?.pages.flatMap((page) => page.items) ?? []);
    return limit === undefined ? all : all.slice(0, limit);
  }, [query.data, limit]);
  if (query.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }
  if (query.isError && query.data === undefined) {
    const failure = classifyFailure(query.error);
    return <RegionError kind={failure.kind} message={text.activityLoadFailed(failure.message)} busy={query.isFetching} onRetry={() => void query.refetch()} />;
  }
  if (entries.length === 0) return <p className="m-0 text-caption text-subtle-foreground">{text.activityEmpty}</p>;
  return (
    <ol className="m-0 flex list-none flex-col gap-2.5 p-0" aria-label={text.activity} data-testid="lark-activity">
      {entries.map((entry) => (
        <ActivityEntry key={entry.id} entry={entry} />
      ))}
      {limit === undefined && query.hasNextPage ? (
        <li>
          <Button size="sm" variant="ghost" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {text.loadMoreActivity}
          </Button>
        </li>
      ) : null}
    </ol>
  );
}

/**
 * 动态去重（X6）：改动提案确认写入时既有「确认写入了 Lark」（change_proposal.applied），又有一条来源是这条提案的写入记录；
 * 两条都在这一行上时只留前者（它写明了是改动提案、以哪个 Lark 账号）。写到别的行的写入记录在那一行上照常显示。
 */
export function activityEntries(entries: readonly ExternalItemActivityEntryDto[]): ExternalItemActivityEntryDto[] {
  const applied = new Set(entries.filter((entry) => entry.action === "change_proposal.applied" && entry.proposal != null).map((entry) => entry.proposal!.proposalId));
  return entries.filter((entry) => !(entry.write !== null && entry.write.origin.kind === "proposal" && entry.write.origin.ref !== null && applied.has(entry.write.origin.ref)));
}

function proposalDetail(proposal: ChangeProposalActivityDto, t: Messages): string {
  const fields = proposal.fields.join(t.lark.listSeparator);
  if (proposal.operation === "update") return fields;
  const operation = t.rooms.proposal.operation[proposal.operation];
  const extra = proposal.operation === "delete" ? proposal.title : fields;
  return extra === "" ? operation : `${operation} · ${extra}`;
}

function ActivityEntry({ entry }: { entry: ExternalItemActivityEntryDto }) {
  const t = useT();
  const text = t.larkBoard.activity;
  const proposal = entry.proposal ?? null;
  // 改动提案改了什么：改字段写字段名；新建 / 删除写「新建行 / 删除行」（删除带上那一行的标题）。
  const detail = proposal === null ? "" : proposalDetail(proposal, t);
  let summary: string;
  let larkUser: string | null = entry.write?.larkUser.name ?? null;
  if (entry.action === "change_proposal.created" && proposal !== null) {
    const agent = proposal.agent === null ? text.agentUnknown : t.rooms.agent.name(proposal.agent.ownerName, agentKindName(proposal.agent.kind));
    summary = text.proposalCreated(agent, detail);
    larkUser = null;
  } else if (entry.action === "change_proposal.applied" && proposal !== null) {
    summary = text.proposalApplied(detail);
    larkUser = proposal.larkUser?.name ?? null;
  } else if (entry.action === "change_proposal.dismissed" && proposal !== null) {
    summary = text.proposalDismissed(detail);
    larkUser = null;
  } else if (entry.action === "change_proposal.failed" && proposal !== null) {
    const code = proposal.code;
    const reasons = t.rooms.proposal.failure;
    // 认得的原因按看的人的语言说；「其他」与认不出的用点按者记下的原话（X7 复核 L5：不吞掉 Lark 给的说明）。
    const known = code !== null && code !== "other" && code in reasons ? reasons[code as keyof typeof reasons] : null;
    summary = text.proposalFailed(detail, known ?? (proposal.message || reasons.other));
    larkUser = proposal.larkUser?.name ?? null;
  } else if (entry.action === "external_item.created" || entry.write === null) summary = text.created;
  else if (entry.write.operation === "create") summary = text.createdRow;
  else if (entry.write.operation === "delete") summary = text.deletedRow;
  else summary = text.written(entry.write.fields.map((field) => field.name).join(t.lark.listSeparator));
  return (
    <li className="flex gap-2.5 text-small" data-testid="lark-activity-entry" data-action={entry.action}>
      <UserAvatar user={entry.actor} size="md" className="mt-px" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span>
          <strong className="font-semibold">{entry.actor.displayName}</strong> <span className="text-muted-foreground">{summary}</span>
          {entry.action === "change_proposal.created" && proposal?.validated === false ? (
            <span className="ml-1.5 text-caption text-warning">{text.proposalUnvalidated}</span>
          ) : null}
        </span>
        <span className="text-caption text-subtle-foreground">
          <time dateTime={entry.createdAt} title={formatDateTime(entry.createdAt)}>
            {formatRelativeTime(entry.createdAt)}
          </time>
          {larkUser === null ? null : <> · {text.as(larkUser)}</>}
        </span>
      </div>
    </li>
  );
}

/**
 * 读不到这一行时（没登录、没权限、找不到）的锚点信息（需求 4.4「显示锚点的标题和链接」）：标题快照与短代号，
 * 下面照常显示原因与动作。没有锚点（只浏览过）时不显示。
 */
export function AnchorFallback({ item, variant }: { item: ExternalItemDto; variant: "peek" | "page" }) {
  const t = useT();
  const title = item.titleSnapshot.trim() === "" ? t.larkBoard.card.untitled : item.titleSnapshot;
  return (
    <div className="flex flex-col gap-1" data-testid="lark-anchor-fallback">
      {variant === "peek" ? (
        <h2 className="m-0 text-page font-semibold break-words">{title}</h2>
      ) : (
        <h1 className="m-0 text-display font-semibold break-words">{title}</h1>
      )}
      <p className="m-0 text-caption text-subtle-foreground">{t.larkBoard.peek.anchorSnapshot(anchorCode(item))}</p>
    </div>
  );
}
