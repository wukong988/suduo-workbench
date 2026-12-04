import type { LarkAssigneeKind, LarkBoardColumnDto, LarkBoardRecordDto } from "@suduo/client-contracts";
import type { ExternalItemDto } from "@suduo/cloud-contracts";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "@/ui/layout-tier";
import { useT } from "../../../i18n/provider.js";
import { DiscussionMarkerView, LarkCard, LarkOptionChip, PriorityBadge, SessionMarkerView } from "./LarkCard.js";
import { anchorCode, columnLabel, type LarkDiscussionMarker, type LarkSessionMarker } from "./model.js";

interface ViewProps {
  columns: readonly LarkBoardColumnDto[];
  groups: ReadonlyMap<string, readonly LarkBoardRecordDto[]>;
  anchors: ReadonlyMap<string, ExternalItemDto>;
  /** 负责人字段是人员还是文本（LarkBoardDto.assigneeKind）。 */
  assigneeKind?: LarkAssigneeKind | undefined;
  /** 本机会话的标记（X4：会话进行中），按行 id。 */
  markers?: ReadonlyMap<string, LarkSessionMarker>;
  /** 讨论未读（X5），按行 id。 */
  discussions?: ReadonlyMap<string, LarkDiscussionMarker>;
  selectedId: string | null;
  /** 有筛选时，没有卡片的列 / 组不显示（与 SuDuo 列表同一做法）。 */
  filtered: boolean;
  onSelect(record: LarkBoardRecordDto): void;
  onOpen(record: LarkBoardRecordDto): void;
}

/**
 * Lark 看板视图（需求 4.3）：按分列字段的选项分列（列顺序与 Lark 一致），每列 272px，与 SuDuo 看板同一套尺寸与样式。
 * 只读：不能拖动，也没有列头的「新建」；新建去 Lark（页面顶部「在 Lark 里新建」）。
 */
/** 卡片上的 SuDuo 标记：会话进行中、讨论未读（线框「● 会话 💬2」）；都没有时不给。 */
function cardMarkers(session: LarkSessionMarker | undefined, discussion: LarkDiscussionMarker | undefined) {
  const running = session?.running === true;
  const unread = (discussion?.unread ?? 0) > 0;
  if (!running && !unread) return {};
  return {
    markers: (
      <>
        {running ? <SessionMarkerView marker={session!} /> : null}
        {unread ? <DiscussionMarkerView marker={discussion!} /> : null}
      </>
    ),
  };
}

export function LarkBoardView({ columns, groups, anchors, assigneeKind, markers, discussions, selectedId, filtered, onSelect, onOpen }: ViewProps) {
  const t = useT();
  return (
    <div
      role="region"
      aria-label={t.larkBoard.board.region}
      className="flex min-h-0 min-w-0 flex-1 items-start gap-3 overflow-auto bg-background px-5 py-4"
      data-testid="lark-board"
    >
      {columns.map((column) => {
        const records = groups.get(column.key) ?? [];
        if (filtered && records.length === 0) return null;
        const label = columnLabel(column, t);
        return (
          <section key={column.key} aria-label={label} data-lark-column={column.key} className="flex w-[272px] shrink-0 flex-col gap-2">
            <header className="flex h-8 items-center gap-2 px-1">
              <h2 className={cn("m-0 flex min-w-0 text-small font-semibold", column.name === null && "text-muted-foreground")}>
                <ColumnName column={column} label={label} />
              </h2>
              <span className="text-caption text-subtle-foreground">{records.length}</span>
            </header>
            <div className="-m-1 flex min-h-16 flex-col gap-2 rounded-lg p-1">
              {records.length === 0 ? (
                <p className="m-0 rounded-md border border-dashed border-border px-3 py-2.5 text-caption text-subtle-foreground">{t.larkBoard.column.cards}</p>
              ) : null}
              {records.map((record) => (
                <LarkCard
                  key={record.recordId}
                  record={record}
                  columnName={label}
                  anchor={anchors.get(record.recordId) ?? null}
                  assigneeKind={assigneeKind}
                  {...cardMarkers(markers?.get(record.recordId), discussions?.get(record.recordId))}
                  selected={record.recordId === selectedId}
                  onFocus={() => onSelect(record)}
                  onClick={() => onOpen(record)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** Lark 列表视图：按分列分组（可折叠），与 SuDuo 列表同一套行高与列宽。手机档只读卡片列表。 */
export function LarkListView({
  columns,
  groups,
  anchors,
  assigneeKind,
  markers,
  discussions,
  selectedId,
  filtered,
  singleColumnMode = false,
  onSelect,
  onOpen,
}: ViewProps & { singleColumnMode?: boolean }) {
  const t = useT();
  const text = t.larkBoard.list;
  const phone = useLayoutTier() === "phone";
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (phone) {
    return (
      <div
        role="region"
        aria-label={text.region}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background px-4 pt-3 pb-6"
        data-testid="lark-list"
      >
        <div className="flex flex-col gap-3">
          {columns.map((column) => {
            const records = groups.get(column.key) ?? [];
            if (!singleColumnMode && records.length === 0) return null;
            const label = columnLabel(column, t);
            return (
              <section key={column.key} aria-label={label} data-lark-column={column.key} className="flex flex-col gap-1.5">
                {singleColumnMode ? null : (
                  <div className="flex items-center gap-2 px-1">
                    <span className={cn("flex min-w-0 text-caption font-semibold", column.name === null && "text-muted-foreground")}>
                      <ColumnName column={column} label={label} />
                    </span>
                    <span className="text-caption text-subtle-foreground">{records.length}</span>
                  </div>
                )}
                {records.length === 0 ? (
                  <div className="rounded-lg border border-border bg-card px-4 py-6 text-center text-small text-subtle-foreground">
                    {t.larkBoard.column.cards}
                  </div>
                ) : (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                    {records.map((record) => (
                      <LarkMobileRow
                        key={record.recordId}
                        record={record}
                        columnName={label}
                        anchor={anchors.get(record.recordId) ?? null}
                        running={markers?.get(record.recordId)?.running === true}
                        discussion={discussions?.get(record.recordId) ?? null}
                        selected={record.recordId === selectedId}
                        onFocus={() => onSelect(record)}
                        onClick={() => onOpen(record)}
                      />
                    ))}
                  </div>
                )}
              </section>
            );
          })}
          <p className="m-0 px-1 text-caption text-subtle-foreground">{t.larkBoard.mobile.readOnlyHint}</p>
        </div>
      </div>
    );
  }

  return (
    <div role="region" aria-label={text.region} className="min-h-0 min-w-0 flex-1 overflow-auto" data-testid="lark-list">
      <div className="sticky top-0 z-10 flex h-8 items-center gap-3 border-b border-border bg-card px-5 text-caption text-subtle-foreground">
        <span className="w-[72px] shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">{text.header.title}</span>
        <span className="w-24 shrink-0">{text.header.priority}</span>
        <span className="w-32 shrink-0">{text.header.assignee}</span>
        <span className="w-44 shrink-0">{text.header.tags}</span>
      </div>
      {columns.map((column) => {
        const records = groups.get(column.key) ?? [];
        if (filtered && records.length === 0) return null;
        const label = columnLabel(column, t);
        const open = !collapsed.has(column.key);
        return (
          <section key={column.key} aria-label={label} data-lark-column={column.key}>
            <div className="flex h-[34px] items-center gap-2 border-b border-border bg-background px-5">
              <button
                type="button"
                aria-expanded={open}
                className="-ml-1.5 flex items-center gap-2 rounded-sm px-1.5 py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => toggle(column.key)}
              >
                <ChevronRightIcon className={cn("size-3.5 text-subtle-foreground transition-transform", open && "rotate-90")} aria-hidden="true" />
                <span className={cn("flex min-w-0 text-small font-semibold", column.name === null && "text-muted-foreground")}>
                  <ColumnName column={column} label={label} />
                </span>
                <span className="text-caption text-subtle-foreground">{records.length}</span>
              </button>
            </div>
            {open && records.length === 0 ? (
              <p className="m-0 border-b border-border px-5 py-2.5 text-caption text-subtle-foreground">{t.larkBoard.column.cards}</p>
            ) : null}
            {open
              ? records.map((record) => (
                  <LarkRow
                    key={record.recordId}
                    record={record}
                    columnName={label}
                    anchor={anchors.get(record.recordId) ?? null}
                    assigneeKind={assigneeKind ?? "people"}
                    running={markers?.get(record.recordId)?.running === true}
                    discussion={discussions?.get(record.recordId) ?? null}
                    selected={record.recordId === selectedId}
                    onFocus={() => onSelect(record)}
                    onClick={() => onOpen(record)}
                  />
                ))
              : null}
          </section>
        );
      })}
    </div>
  );
}

/** 列名：Lark 选项的徽标（与 Lark 里的颜色一致）；「没有分列值」那一列是普通文字。 */
function ColumnName({ column, label }: { column: LarkBoardColumnDto; label: string }) {
  if (column.name === null) return <span className="truncate">{label}</span>;
  return <LarkOptionChip option={{ name: column.name, color: column.color }} className="max-w-[220px]" data-testid="lark-column-chip" />;
}

function LarkRow({
  record,
  columnName,
  anchor,
  assigneeKind,
  running,
  discussion,
  selected,
  onFocus,
  onClick,
}: {
  record: LarkBoardRecordDto;
  columnName: string;
  anchor: ExternalItemDto | null;
  assigneeKind: LarkAssigneeKind;
  /** 有本机会话正在跑（X4）。 */
  running: boolean;
  /** 这一行的讨论未读（X5）。 */
  discussion: LarkDiscussionMarker | null;
  selected: boolean;
  onFocus(): void;
  onClick(): void;
}) {
  const t = useT();
  const descriptionId = useId();
  const title = record.title.trim() === "" ? t.larkBoard.card.untitled : record.title;
  const code = anchor === null ? null : anchorCode(anchor);
  const assignees = record.assignee.join(t.lark.listSeparator);
  return (
    <button
      type="button"
      data-lark-record-id={record.recordId}
      data-testid="lark-row"
      aria-label={code === null ? title : `${code} ${title}`}
      aria-describedby={descriptionId}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex h-10 w-full items-center gap-3 border-b border-border bg-card px-5 text-left outline-none",
        "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "bg-primary-soft hover:bg-primary-soft",
      )}
      onFocus={onFocus}
      onClick={onClick}
    >
      <span id={descriptionId} className="sr-only">
        {t.larkBoard.card.description(columnName, record.priority?.name ?? null, assignees)}
        {record.tags.length === 0 ? "" : ` · ${record.tags.map((tag) => tag.name).join(t.lark.listSeparator)}`}
      </span>
      <span className="w-[72px] shrink-0 font-mono text-caption text-subtle-foreground">{code ?? ""}</span>
      <span className={cn("min-w-0 flex-1 truncate text-body font-medium", record.title.trim() === "" && "text-muted-foreground")}>{title}</span>
      {running ? (
        <span className="size-1.5 shrink-0 rounded-full bg-success" title={t.larkBoard.session.marker.running} data-testid="lark-row-running">
          <span className="sr-only">{t.larkBoard.session.marker.running}</span>
        </span>
      ) : null}
      {discussion === null ? null : <DiscussionMarkerView marker={discussion} />}
      <span className="flex w-24 shrink-0 items-center">{record.priority === null ? null : <PriorityBadge priority={record.priority} />}</span>
      <span className="flex w-32 shrink-0 items-center gap-1.5 text-small" title={assignees}>
        {record.assignee.length === 0 ? null : (
          <>
            {assigneeKind === "people" ? (
              <Avatar size="md" aria-hidden="true">
                <AvatarFallback name={record.assignee[0] ?? ""} />
              </Avatar>
            ) : null}
            <span className="truncate">{assignees}</span>
          </>
        )}
      </span>
      <span className="flex w-44 shrink-0 items-center gap-1 overflow-hidden">
        {record.tags.slice(0, 2).map((tag, index) => (
          <LarkOptionChip key={`${tag.name}-${String(index)}`} option={tag} className="max-w-[96px]" />
        ))}
        {record.tags.length > 2 ? <span className="text-caption text-subtle-foreground">{t.larkBoard.card.moreTags(record.tags.length - 2)}</span> : null}
      </span>
    </button>
  );
}

/** 手机端 Lark 只读列表行：展示编号、标题、分列、负责人与优先级，点开进详情，不提供任何编辑入口。 */
function LarkMobileRow({
  record,
  columnName,
  anchor,
  running,
  discussion,
  selected,
  onFocus,
  onClick,
}: {
  record: LarkBoardRecordDto;
  columnName: string;
  anchor: ExternalItemDto | null;
  running: boolean;
  discussion: LarkDiscussionMarker | null;
  selected: boolean;
  onFocus(): void;
  onClick(): void;
}) {
  const t = useT();
  const descriptionId = useId();
  const title = record.title.trim() === "" ? t.larkBoard.card.untitled : record.title;
  const code = anchor === null ? null : anchorCode(anchor);
  const assignees = record.assignee.join(t.lark.listSeparator);
  const metaParts = [columnName, assignees === "" ? null : assignees].filter((part): part is string => part !== null);

  return (
    <button
      type="button"
      data-lark-record-id={record.recordId}
      data-testid="lark-row"
      aria-label={code === null ? title : `${code} ${title}`}
      aria-describedby={descriptionId}
      aria-current={selected ? "true" : undefined}
      onFocus={onFocus}
      onClick={onClick}
      className={cn(
        "flex min-h-16 w-full items-center gap-2.5 bg-card px-3.5 py-3 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "bg-primary-soft",
      )}
    >
      <span id={descriptionId} className="sr-only">
        {t.larkBoard.card.description(columnName, record.priority?.name ?? null, assignees)}
        {record.tags.length === 0 ? "" : ` · ${record.tags.map((tag) => tag.name).join(t.lark.listSeparator)}`}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-1.5">
          {code === null ? null : (
            <span className="shrink-0 font-mono text-caption text-subtle-foreground">{code}</span>
          )}
          <span className={cn("min-w-0 flex-1 truncate text-body font-semibold text-foreground", record.title.trim() === "" && "text-muted-foreground")}>
            {title}
          </span>
          {running ? (
            <span className="size-1.5 shrink-0 rounded-full bg-success" title={t.larkBoard.session.marker.running} data-testid="lark-row-running">
              <span className="sr-only">{t.larkBoard.session.marker.running}</span>
            </span>
          ) : null}
          {discussion === null ? null : <DiscussionMarkerView marker={discussion} />}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption text-subtle-foreground">
          <span className="truncate">{metaParts.join(" · ")}</span>
          {record.tags.slice(0, 2).map((tag, index) => (
            <LarkOptionChip key={`${tag.name}-${String(index)}`} option={tag} className="max-w-[96px]" />
          ))}
        </span>
      </span>
      {record.priority === null ? null : (
        <span className="shrink-0">
          <PriorityBadge priority={record.priority} />
        </span>
      )}
      <ChevronRightIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
    </button>
  );
}
