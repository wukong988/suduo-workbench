import type { LarkAssigneeKind, LarkBoardRecordDto, LarkOptionValueDto } from "@suduo/client-contracts";
import type { ExternalItemDto } from "@suduo/cloud-contracts";
import { MessagesSquareIcon } from "lucide-react";
import { useId, type ComponentProps, type ReactNode } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useT } from "../../../i18n/provider.js";
import { MentionBadge, UnreadBadge } from "../../rooms/components/RoomBadges.js";
import { larkChipClass } from "./lark-colors.js";
import { anchorCode, type LarkDiscussionMarker } from "./model.js";

/** 卡片上最多显示几个标签，其余折成「+n」。 */
const TAG_LIMIT = 3;

/**
 * Lark 看板的卡片（需求 4.3，线框「需求页 · Lark 看板」）：优先级（Lark 的选项名与颜色）、锚点短代号（已在 SuDuo 里用过时）、
 * 负责人（人员字段是名字首字头像，文本字段直接显示原文）、标题（两行）、分段文字开头（一行）、模块 / 标签（Lark 的颜色）。
 * 只读：没有拖动、没有改状态的快捷键；整张卡是一个按钮，点击或 Enter 打开速览。
 * `markers`：SuDuo 侧的标记（会话进行中 X4、讨论未读 X5）从这里加进来。
 */
export function LarkCard({
  record,
  columnName,
  anchor,
  assigneeKind = "people",
  selected = false,
  markers,
  className,
  ...props
}: {
  record: LarkBoardRecordDto;
  columnName: string;
  anchor: ExternalItemDto | null;
  /** 负责人字段是人员还是文本（LarkBoardDto.assigneeKind）。 */
  assigneeKind?: LarkAssigneeKind | undefined;
  selected?: boolean;
  markers?: ReactNode;
} & ComponentProps<"button">) {
  const t = useT();
  const descriptionId = useId();
  const title = record.title.trim() === "" ? t.larkBoard.card.untitled : record.title;
  const code = anchor === null ? null : anchorCode(anchor);
  const assignees = record.assignee.join(t.lark.listSeparator);
  const shownTags = record.tags.slice(0, TAG_LIMIT);
  return (
    <button
      type="button"
      data-lark-record-id={record.recordId}
      data-testid="lark-card"
      aria-label={code === null ? title : `${code} ${title}`}
      aria-describedby={descriptionId}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "group/card flex w-full cursor-pointer flex-col gap-1.5 rounded-md border border-border bg-card px-3 py-2.5 text-left shadow-1 outline-none",
        "transition-[border-color,box-shadow] duration-100 hover:border-border-strong",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        selected && "border-primary shadow-[0_0_0_1px_var(--primary)] hover:border-primary",
        className,
      )}
      {...props}
    >
      <span id={descriptionId} className="sr-only">
        {t.larkBoard.card.description(columnName, record.priority?.name ?? null, assignees)}
      </span>
      {record.priority === null && code === null && record.assignee.length === 0 ? null : (
        <span className="flex w-full items-center gap-2">
          {record.priority === null ? null : <PriorityBadge priority={record.priority} />}
          {code === null ? null : (
            <span className="font-mono text-caption text-subtle-foreground" title={t.larkBoard.card.anchored(code)} data-testid="lark-card-code">
              {code}
            </span>
          )}
          {record.assignee.length === 0 ? null : assigneeKind === "text" ? (
            <span className="ml-auto min-w-0 max-w-[55%] truncate text-caption text-muted-foreground" title={assignees} aria-hidden="true" data-testid="lark-card-assignee">
              {assignees}
            </span>
          ) : (
            <span className="ml-auto inline-flex" title={assignees}>
              <Avatar size="md" aria-hidden="true">
                <AvatarFallback name={record.assignee[0] ?? ""} />
              </Avatar>
            </span>
          )}
        </span>
      )}
      <span className="line-clamp-2 text-body font-medium text-foreground">{title}</span>
      {record.summary === "" ? null : <span className="line-clamp-1 w-full text-caption text-muted-foreground">{record.summary}</span>}
      {shownTags.length === 0 && markers === undefined ? null : (
        <span className="mt-0.5 flex w-full flex-wrap items-center gap-1">
          {shownTags.map((tag, index) => (
            <LarkOptionChip key={`${tag.name}-${String(index)}`} option={tag} className="max-w-[140px]" />
          ))}
          {record.tags.length > TAG_LIMIT ? (
            <span className="text-caption text-subtle-foreground" title={record.tags.slice(TAG_LIMIT).map((tag) => tag.name).join(t.lark.listSeparator)}>
              {t.larkBoard.card.moreTags(record.tags.length - TAG_LIMIT)}
            </span>
          ) : null}
          {markers === undefined ? null : <span className="ml-auto inline-flex items-center gap-2">{markers}</span>}
        </span>
      )}
    </button>
  );
}

/** 优先级徽标：Lark 的选项名与颜色。 */
export function PriorityBadge({ priority, className }: { priority: LarkOptionValueDto; className?: string }) {
  return <LarkOptionChip option={priority} className={cn("max-w-[120px]", className)} data-testid="lark-priority" />;
}

/**
 * Lark 选项徽标（列、优先级、模块 / 标签、筛选菜单）：颜色与 Lark 里一致（lark-colors.ts），形状与 SuDuo 的徽标相同；
 * 没有颜色的（文本字段当标签）用描边徽标。
 */
export function LarkOptionChip({ option, className, ...props }: { option: LarkOptionValueDto } & ComponentProps<"span">) {
  const tone = larkChipClass(option.color);
  return (
    <Badge variant={tone === null ? "outline" : "neutral"} className={cn(tone, className)} title={option.name} data-lark-color={option.color ?? undefined} {...props}>
      <span className="truncate">{option.name}</span>
    </Badge>
  );
}

/** 卡片上的「会话进行中」标记（X4）：有会话在跑时一个点，否则不显示。 */
export function SessionMarkerView({ marker }: { marker: { count: number; running: boolean } }) {
  const t = useT();
  if (!marker.running) return null;
  return (
    <span className="inline-flex items-center gap-1 text-caption text-subtle-foreground" title={t.larkBoard.session.marker.sessions(marker.count)} data-testid="lark-card-running">
      <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
      {t.larkBoard.session.marker.running}
    </span>
  );
}

/** 卡片上的「讨论未读」标记（X5，线框里的「💬2」）：这一行的讨论里有未读时显示条数，有人 @ 我时带 @。 */
export function DiscussionMarkerView({ marker }: { marker: LarkDiscussionMarker }) {
  const t = useT();
  if (marker.unread <= 0) return null;
  // 与讨论列表、讨论按钮同款的未读与 @ 小标记。
  return (
    <span className="inline-flex items-center gap-1" title={t.larkBoard.card.discussions(marker.unread, marker.mentioned)} data-testid="lark-card-discussions">
      <MessagesSquareIcon className="size-3.5 text-subtle-foreground" aria-hidden="true" />
      {marker.mentioned ? <MentionBadge /> : null}
      <UnreadBadge count={marker.unread} />
      <span className="sr-only">{t.larkBoard.card.discussions(marker.unread, marker.mentioned)}</span>
    </span>
  );
}
