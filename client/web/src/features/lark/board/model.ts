import type {
  LarkAssigneeKind,
  LarkBoardColumnDto,
  LarkBoardRecordDto,
  LarkCellDto,
  LarkFieldDto,
  LarkMappingSlot,
  LarkOptionValueDto,
  LarkRecordCells,
  SessionListItemDto,
} from "@suduo/client-contracts";
import type { ExternalFieldMapping, ExternalItemDto, RoomDto } from "@suduo/cloud-contracts";
import { formatExternalItemNumber } from "@suduo/cloud-contracts";
import type { Messages } from "../../../i18n/messages/index.js";
import { formatClock } from "../../../ui/format.js";

/**
 * Lark 看板的纯逻辑（需求看板接入 Lark X3）：地址参数、本机筛选、看板来源的记忆、按 Lark 的格式显示日期、「x 分钟前更新」。
 * 不碰网络与 React，方便单测。
 */

// ── 地址参数 ──────────────────────────────────────────────────────────────────

/**
 * Lark 看板在需求页地址上的参数（与 SuDuo 看板的 view、q 共用）：
 * board=lark 表示在看 Lark 看板；col 分列筛选（列的 key）；pri 优先级筛选（选项名，`-` 是无优先级）；tag 模块 / 标签筛选；
 * lview 按哪个 Lark 视图读（空串 = 不按视图，缺省 = 接入时的视图）；lark 是速览中的行 id。
 */
export interface LarkBoardSearch {
  /** lark = 看 Lark 看板；suduo = 明确看 SuDuo 看板（不按本机记住的来）。 */
  board?: "lark" | "suduo";
  col?: string;
  pri?: string[];
  tag?: string[];
  lview?: string;
  lark?: string;
}

/** 优先级筛选里的「无优先级」。 */
export const LARK_PRIORITY_NONE = "-";

const LIST_MAX = 30;
const VALUE_MAX = 200;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;

function stringList(value: unknown): string[] | undefined {
  const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const cleaned = items.filter((item): item is string => typeof item === "string" && item !== "" && item.length <= VALUE_MAX).slice(0, LIST_MAX);
  return cleaned.length === 0 ? undefined : [...new Set(cleaned)];
}

export function validateLarkBoardSearch(search: Record<string, unknown>): LarkBoardSearch {
  const result: LarkBoardSearch = {};
  if (search["board"] === "lark" || search["board"] === "suduo") result.board = search["board"];
  const column = search["col"];
  if (typeof column === "string" && column !== "" && column.length <= VALUE_MAX) result.col = column;
  const priorities = stringList(search["pri"]);
  if (priorities !== undefined) result.pri = priorities;
  const tags = stringList(search["tag"]);
  if (tags !== undefined) result.tag = tags;
  const view = search["lview"];
  if (typeof view === "string" && (view === "" || ID.test(view))) result.lview = view;
  const peek = search["lark"];
  if (typeof peek === "string" && ID.test(peek)) result.lark = peek;
  return result;
}

/**
 * 地址决定的看板来源：`board=lark` / `board=suduo` 照办；带着 SuDuo 看板专属的参数（状态、负责人、优先级筛选、需求速览）
 * 而没写 board 的，是指向 SuDuo 看板的链接（概览的状态分布、旧地址重定向），按 SuDuo 看板开；其余交给本机记住的选择。
 */
export function boardParamFromSearch(search: Record<string, unknown>): "lark" | "suduo" | undefined {
  if (search["board"] === "lark" || search["board"] === "suduo") return search["board"];
  for (const key of ["status", "assignee", "priority", "peek"]) if (search[key] !== undefined) return "suduo";
  return undefined;
}

// ── 筛选（在本机做，需求 4.3） ────────────────────────────────────────────────

export interface LarkBoardFilters {
  query?: string | undefined;
  column?: string | undefined;
  priorities?: readonly string[] | undefined;
  tags?: readonly string[] | undefined;
}

export function hasFilters(filters: LarkBoardFilters): boolean {
  return (filters.query ?? "").trim() !== "" || filters.column !== undefined || (filters.priorities?.length ?? 0) > 0 || (filters.tags?.length ?? 0) > 0;
}

/** 搜索标题、标签、负责人（不分大小写）；分列、优先级、模块 / 标签按选中的值。 */
export function filterRecords(records: readonly LarkBoardRecordDto[], filters: LarkBoardFilters): LarkBoardRecordDto[] {
  const query = (filters.query ?? "").trim().toLowerCase();
  const priorities = new Set(filters.priorities ?? []);
  const tags = new Set(filters.tags ?? []);
  return records.filter((record) => {
    if (filters.column !== undefined && record.column !== filters.column) return false;
    if (priorities.size > 0 && !priorities.has(record.priority?.name ?? LARK_PRIORITY_NONE)) return false;
    if (tags.size > 0 && !record.tags.some((tag) => tags.has(tag.name))) return false;
    if (query === "") return true;
    const haystack = [record.title, ...record.tags.map((tag) => tag.name), ...record.assignee].join("\n").toLowerCase();
    return haystack.includes(query);
  });
}

/** 按列分组（列的顺序就是 Lark 里选项的顺序）。 */
export function groupByColumn(columns: readonly LarkBoardColumnDto[], records: readonly LarkBoardRecordDto[]): Map<string, LarkBoardRecordDto[]> {
  const groups = new Map<string, LarkBoardRecordDto[]>(columns.map((column) => [column.key, []]));
  for (const record of records) groups.get(record.column)?.push(record);
  return groups;
}

/** 看板上出现过的标签（按出现顺序去重），给筛选菜单。 */
export function tagOptions(records: readonly LarkBoardRecordDto[]): LarkOptionValueDto[] {
  const seen = new Map<string, LarkOptionValueDto>();
  for (const record of records) for (const tag of record.tags) if (!seen.has(tag.name)) seen.set(tag.name, tag);
  return [...seen.values()];
}

export function columnLabel(column: LarkBoardColumnDto | undefined, t: Messages): string {
  return column === undefined || column.name === null ? t.larkBoard.column.empty : column.name;
}

// ── 日期（按 Lark 字段的显示格式） ────────────────────────────────────────────

const DATE_TOKENS = /yyyy|MM|dd|HH|mm|ss/gu;
const DATE_FORMAT_CHARS = /^[yMdHms\s/\-:.,年月日]+$/u;

/**
 * 按 Lark 字段设的显示格式（`yyyy/MM/dd`、`yyyy-MM-dd HH:mm`、`MM/dd/yyyy`…）显示日期，用本机时区（与在 Lark 里看到的一致）；
 * 没给格式、格式里有认不出的写法时，交给 `fallback`（SuDuo 的日期时间格式）。
 */
export function formatLarkDate(iso: string, format: string | undefined, fallback: (iso: string) => string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  if (format === undefined || !DATE_FORMAT_CHARS.test(format) || !/yyyy|MM|dd/u.test(format)) return fallback(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return format.replace(DATE_TOKENS, (token) => {
    switch (token) {
      case "yyyy":
        return String(date.getFullYear());
      case "MM":
        return pad(date.getMonth() + 1);
      case "dd":
        return pad(date.getDate());
      case "HH":
        return pad(date.getHours());
      case "mm":
        return pad(date.getMinutes());
      default:
        return pad(date.getSeconds());
    }
  });
}

// ── 锚点与时间 ────────────────────────────────────────────────────────────────

/** 行 → 锚点（同一张表的同一行）。 */
export function anchorIndex(items: readonly ExternalItemDto[] | undefined, baseToken: string, tableId: string): Map<string, ExternalItemDto> {
  const index = new Map<string, ExternalItemDto>();
  for (const item of items ?? []) if (item.baseToken === baseToken && item.tableId === tableId) index.set(item.recordId, item);
  return index;
}

export function anchorCode(item: ExternalItemDto): string {
  return formatExternalItemNumber(item.source, item.number);
}

/** 会话挂的 Lark 行的短代号（LK-12）；没有编号为 null。 */
export function externalCode(number: number | null): string | null {
  return number === null ? null : formatExternalItemNumber("lark", number);
}

// ── 卡片上的会话标记（X4） ────────────────────────────────────────────────────

export interface LarkSessionMarker {
  /** 这一行的本机会话数（不含已删除）。 */
  count: number;
  /** 有会话正在跑。 */
  running: boolean;
}

/** 本机会话列表 → 看板这张表上每一行的会话标记（按行 id）。 */
export function sessionMarkers(items: readonly SessionListItemDto[], tableId: string): Map<string, LarkSessionMarker> {
  const markers = new Map<string, LarkSessionMarker>();
  for (const item of items) {
    const external = item.externalItem;
    if (external === null || external === undefined || external.tableId !== tableId) continue;
    const current = markers.get(external.recordId) ?? { count: 0, running: false };
    markers.set(external.recordId, { count: current.count + 1, running: current.running || item.runStatus.running });
  }
  return markers;
}

/** 卡片上的讨论标记（X5）：这一行的讨论里我的未读、有没有人 @ 我。 */
export interface LarkDiscussionMarker {
  unread: number;
  mentioned: boolean;
}

/**
 * 讨论标记（按行 id）：项目的讨论列表（一律按全部取，实时推送随时写进同一份缓存）里挂在这张表的行上、没归档的那些；
 * 讨论列表还没取到时退回锚点列表里云端算好的未读（X5 起有）。
 */
export function discussionMarkers(
  rooms: readonly RoomDto[] | undefined,
  anchors: ReadonlyMap<string, ExternalItemDto>,
  location: { baseToken: string; tableId: string },
): Map<string, LarkDiscussionMarker> {
  const markers = new Map<string, LarkDiscussionMarker>();
  if (rooms === undefined) {
    for (const [recordId, anchor] of anchors) {
      if ((anchor.unreadCount ?? 0) > 0) markers.set(recordId, { unread: anchor.unreadCount ?? 0, mentioned: false });
    }
    return markers;
  }
  for (const room of rooms) {
    const item = room.externalItem ?? null;
    if (room.kind !== "external" || item === null || room.archivedAt !== null) continue;
    if (item.baseToken !== location.baseToken || item.tableId !== location.tableId) continue;
    const current = markers.get(item.recordId) ?? { unread: 0, mentioned: false };
    markers.set(item.recordId, {
      unread: current.unread + Math.max(0, room.viewer.unreadCount),
      mentioned: current.mentioned || room.viewer.mentionCount > 0,
    });
  }
  return markers;
}

/** 「刚刚更新 / x 分钟前更新 / 14:32 更新」。 */
export function updatedLabel(fetchedAt: string, now: number, t: Messages): string {
  const at = Date.parse(fetchedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return t.larkBoard.page.updatedJustNow;
  if (minutes < 60) return t.larkBoard.page.updatedMinutesAgo(minutes);
  return t.larkBoard.page.updatedAt(formatClock(new Date(at)));
}

// ── 看板来源的记忆（R2：个人的视图选择，本机按项目记住） ──────────────────────

export type BoardSource = "suduo" | "lark";

const listeners = new Set<() => void>();

export function boardChoiceKey(projectId: string): string {
  return `suduo.requirements.board.${projectId}`;
}

export function readBoardChoice(projectId: string): BoardSource {
  try {
    return window.localStorage.getItem(boardChoiceKey(projectId)) === "lark" ? "lark" : "suduo";
  } catch {
    return "suduo";
  }
}

export function writeBoardChoice(projectId: string, choice: BoardSource): void {
  try {
    window.localStorage.setItem(boardChoiceKey(projectId), choice);
  } catch {
    // 记不住只影响下次打开时默认看哪个看板。
  }
  for (const listener of listeners) listener();
}

export function subscribeBoardChoice(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key?.startsWith("suduo.requirements.board.") === true) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

// ── 接入向导：字段候选与预览（需求 4.2 ②） ─────────────────────────────────────

/** Lark 字段类型（与本机服务的 lark-values.ts 一致）。 */
const FIELD = { text: 1, number: 2, singleSelect: 3, multiSelect: 4, user: 11, phone: 13, url: 15, lookup: 19, formula: 20, createdUser: 1003, modifiedUser: 1004, autoNumber: 1005 } as const;

const PEOPLE_TYPES: readonly number[] = [FIELD.user, FIELD.createdUser, FIELD.modifiedUser];

const SLOT_TYPES: Readonly<Record<LarkMappingSlot, readonly number[]>> = {
  title: [FIELD.text, FIELD.number, FIELD.phone, FIELD.formula, FIELD.lookup, FIELD.autoNumber],
  column: [FIELD.singleSelect],
  priority: [FIELD.singleSelect],
  assignee: [FIELD.user, FIELD.text, FIELD.createdUser, FIELD.modifiedUser],
  tags: [FIELD.singleSelect, FIELD.multiSelect, FIELD.text],
  links: [FIELD.url],
  sections: [FIELD.text, FIELD.formula, FIELD.lookup],
};

/** 每个位置能选哪些字段（标题另外总能选主字段）。 */
export function fieldCandidates(fields: readonly LarkFieldDto[], slot: LarkMappingSlot): LarkFieldDto[] {
  const types = SLOT_TYPES[slot];
  return fields.filter((field) => types.includes(field.type) || (slot === "title" && field.isPrimary));
}

/** 标题和看板分列必须选（云端配置的必填项）。 */
export function mappingComplete(mapping: ExternalFieldMapping | null): mapping is ExternalFieldMapping {
  return mapping !== null && mapping.title !== "" && mapping.column !== "";
}

function cellOptionValues(cell: LarkCellDto | undefined): LarkOptionValueDto[] {
  if (cell === undefined) return [];
  if (cell.options !== undefined) return cell.options;
  if (cell.names !== undefined) return cell.names.map((name) => ({ name, color: null }));
  return cell.text === "" ? [] : [{ name: cell.text, color: null }];
}

/** 负责人对应的字段是人员类（头像与名字）还是文本等其他字段（原样显示文字），与本机服务同一规则。 */
export function assigneeKindOf(fields: readonly LarkFieldDto[], mapping: ExternalFieldMapping): LarkAssigneeKind {
  const field = mapping.assignee === null ? undefined : fields.find((candidate) => candidate.id === mapping.assignee);
  return field !== undefined && PEOPLE_TYPES.includes(field.type) ? "people" : "text";
}

/** 用当前的对应把预览的一行渲染成卡片（与看板的卡片同一形状）。 */
export function previewRecord(
  row: { recordId: string; cells: LarkRecordCells },
  mapping: ExternalFieldMapping,
): LarkBoardRecordDto & { columnName: string | null; columnColor: number | null } {
  const cell = (id: string | null) => (id === null || id === "" ? undefined : row.cells[id]);
  const columnName = cell(mapping.column)?.options?.[0]?.name ?? null;
  const columnColor = cell(mapping.column)?.options?.[0]?.color ?? null;
  const summary = mapping.sections.map((id) => cell(id)?.text ?? "").find((text) => text.trim() !== "") ?? "";
  return {
    recordId: row.recordId,
    title: cell(mapping.title)?.text ?? "",
    column: columnName === null ? "empty" : `opt:${columnName}`,
    columnName,
    columnColor,
    priority: cellOptionValues(cell(mapping.priority))[0] ?? null,
    assignee: cellOptionValues(cell(mapping.assignee)).map((option) => option.name),
    tags: mapping.tags.flatMap((id) => cellOptionValues(cell(id))),
    summary: summary.replace(/\s+/gu, " ").trim().slice(0, 160),
  };
}

/** 设置里的字段对应摘要：每项「标题 需求名」「看板分列 状态」…；字段名取不到（没登录）时为 null。 */
export function mappingSummary(mapping: ExternalFieldMapping, fields: readonly LarkFieldDto[] | null, t: Messages): string[] | null {
  if (fields === null) return null;
  const name = (id: string) => fields.find((field) => field.id === id)?.name ?? null;
  const slots = t.larkBoard.connect.slots;
  const parts: string[] = [];
  const add = (slot: LarkMappingSlot, ids: readonly (string | null)[]) => {
    const names = ids.filter((id): id is string => id !== null && id !== "").map(name).filter((value): value is string => value !== null);
    if (names.length > 0) parts.push(`${slots[slot]} ${names.join(t.lark.listSeparator)}`);
  };
  add("title", [mapping.title]);
  add("column", [mapping.column]);
  add("priority", [mapping.priority]);
  add("assignee", [mapping.assignee]);
  add("tags", mapping.tags);
  add("links", mapping.links);
  add("sections", mapping.sections);
  return parts;
}

/** 两份字段对应是否相同（逐项比，不看键的顺序：云端 jsonb 交回的键顺序会变）。 */
export function sameMapping(left: ExternalFieldMapping, right: ExternalFieldMapping): boolean {
  const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, index) => value === b[index]);
  return (
    left.title === right.title &&
    left.column === right.column &&
    left.priority === right.priority &&
    left.assignee === right.assignee &&
    sameList(left.tags, right.tags) &&
    sameList(left.links, right.links) &&
    sameList(left.sections, right.sections)
  );
}
