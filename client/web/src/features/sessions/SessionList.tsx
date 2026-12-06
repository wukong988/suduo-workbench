import {
  DndContext,
  DragOverlay,
  type Announcements,
  type DragEndEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type {
  SessionDelegationSummaryDto,
  SessionListItemDto,
  SessionMarkDto,
  SessionMarkKind,
  SessionPinDto,
  SessionPinKind,
  UpdateSessionMarkRequest,
  UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ArrowUpToLineIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HashIcon,
  MailIcon,
  MailOpenIcon,
  MessageCircleIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  MoveVerticalIcon,
  PanelLeftCloseIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  SquareCheckIcon,
  StickyNoteIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLossCheck, useT } from "../../i18n/provider.js";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { useTouchDevice } from "../../app/touch.js";
import { useDragSensors } from "../../lib/dnd-sensors.js";
import type { Messages } from "../../i18n/messages/index.js";
import { formatRelativeTime } from "../../ui/format.js";
import type { SessionLiveRunState, SessionUiStatus } from "../../ui/session-status.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuSub,
  AdaptiveMenuSubContent,
  AdaptiveMenuSubTrigger,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { MobileRowMoreButton, MobileSessionSwipeRow } from "./MobileSessionSwipeRow.js";
import { SessionStatusDot } from "./SessionStatusDot.js";
import { EndStaleDialog } from "./EndStaleDialog.js";
import { GroupCardContent, MarkBadges, MarkCard, SessionCardContent, type MarkCardHandle, type MarkUpdater } from "./SessionMarkCard.js";
import {
  allGroupsOf,
  buildSourceList,
  containerKeys,
  findMatchedFoldedChild,
  foldDelegated,
  foldEligibleSessions,
  formatDelegationSummary,
  GROUP_PREVIEW_LIMIT,
  groupMarkCounts,
  groupAttention,
  groupByDay,
  hasMarkContent,
  lastActivity,
  matchesFilter,
  matchesSearch,
  matchesStatusWithFolded,
  memberAgentIds,
  nestByParent,
  orderGroupSessions,
  pendingApprovalCount,
  pinKey,
  pinTargetOf,
  readCollapsedGroups,
  rowStatus,
  sessionListViewOf,
  sourceGroupKey,
  sourceGroupNumber,
  sourceGroupOf,
  writeCollapsedGroups,
  type RememberedFoldKind,
  type SessionFilter,
  type SessionMarks,
  type SessionSource,
  type SourceGroup,
  type SourceListModel,
} from "./session-list.js";
import {
  generalSplitsByDay,
  groupContainer,
  GROUPS_CONTAINER,
  keepHidden,
  moveKey,
  parseSortableId,
  PINNED_CONTAINER,
  sameContainerCollision,
  sessionItemKey,
  sortableId,
  withContainerOrder,
  type ListOrder,
} from "./session-order.js";

const NO_AGENT_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * 行上「从哪来」的那一句：接着做的写「接续自」，委派 / 评审子会话单独显示时（上级不在当前列表里，主理会话成员栏 R1.2）
 * 写「委派自 / 评审」；父会话一个都找不到、或是试做会话时不写。
 */
function parentLabelOf(item: SessionListItemDto, titles: ReadonlyMap<string, string>, t: Messages): string | null {
  // 上级已归档 / 删除时列表里找不到它，用接口带来的标题（成员栏二期 R7.3）。
  const title = item.parentSessionId == null ? undefined : (titles.get(item.parentSessionId) ?? item.parentTitle);
  if (title === undefined) return null;
  if (item.relation === "continue") return t.sessionLinks.list.continuedFrom(title);
  if (item.relation === "delegate") return t.sessionLinks.list.delegatedFrom(title);
  if (item.relation === "review") return t.sessionLinks.list.reviewOf(title);
  return null;
}

/** 成员叠放头像最多显示几个，多出来的显示 +N（主理会话成员栏 R2）。 */
const MAX_MEMBER_AVATARS = 3;

/** 各家 Agent 小头像的语义配色（仅使用 tokens.css 的设计令牌，亮暗两套自动适配）。 */
const AGENT_AVATAR_TONES: Readonly<Record<string, string>> = {
  "claude-code": "bg-warning-soft text-warning",
  agy: "bg-primary-soft text-primary-text",
  codex: "bg-success-soft text-success",
  gemini: "bg-lark-violet-soft text-status-refine",
  opencode: "bg-lark-turquoise-soft text-status-test",
};

const FALLBACK_AVATAR_TONES = [
  "bg-primary-soft text-primary-text",
  "bg-warning-soft text-warning",
  "bg-success-soft text-success",
  "bg-muted text-muted-foreground",
] as const;

function agentAvatarTone(agentId: string): string {
  const known = AGENT_AVATAR_TONES[agentId];
  if (known !== undefined) return known;
  let hash = 0;
  for (let index = 0; index < agentId.length; index += 1) {
    hash = (hash * 31 + agentId.charCodeAt(index)) >>> 0;
  }
  return FALLBACK_AVATAR_TONES[hash % FALLBACK_AVATAR_TONES.length] ?? "bg-muted text-muted-foreground";
}

function resolveAgentName(agentId: string | undefined, agentNames: ReadonlyMap<string, string>, fallbackDisplayName?: string): string {
  if (agentId === undefined || agentId === "") return fallbackDisplayName ?? "";
  return agentNames.get(agentId) ?? fallbackDisplayName ?? agentId;
}

function agentInitial(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") return "?";
  return Array.from(trimmed)[0]?.toUpperCase() ?? "?";
}

/**
 * 这一项还在这一处所属的范围里吗（会话没删）：组这一层认组键，组里认会话；置顶区一律不放回（复核 M1、L1）。
 */
function stillInContainer(items: readonly SessionListItemDto[], container: string): (key: string) => boolean {
  if (container === PINNED_CONTAINER) return () => false;
  const groupKeyOf = (item: SessionListItemDto) => {
    const group = sourceGroupOf(item);
    return sourceGroupKey(group.kind, group.targetId);
  };
  if (container === GROUPS_CONTAINER) {
    const keys = new Set(items.map(groupKeyOf));
    return (key) => keys.has(key);
  }
  const keys = new Set(items.filter((item) => groupContainer(groupKeyOf(item)) === container).map((item) => sessionItemKey(item.id)));
  return (key) => keys.has(key);
}

/** 老会话没记需求编号与标题时，页面按需求 id 查到的补充（需求 4.9）。 */
export interface GroupFallback {
  number: number | null;
  title: string | null;
}

/**
 * 会话列表栏（需求 §4.5，只列当前项目）：新建、搜索、状态筛选（全部 / 运行中 / 需要我 / 已结束 / 房间任务）、
 * 来源切换（全部 / 普通会话 / Lark 看板 / SuDuo 看板，会话列表按来源分组与置顶 R1）。
 * 普通会话一组、每条 Lark 行与 SuDuo 需求各一组，组可折叠（R2–R7）；最上面是置顶区（普通会话单个、需求整组，R8）。
 * 「普通会话」切换项与房间任务平铺、按今天 / 昨天 / 更早分（「普通会话」拖过之后不分段）。
 * 每行：状态、标题、最后活动时间；第二行 Agent 名（一律显示，R11）、等你确认、最后一句；「…」里置顶、移动、重命名（原地）、归档、删除。
 * 房间任务行（共享 Agent 在本机执行的会话）：标题是话题，标签是房间名；「…」里可回到讨论里的那个话题。
 * 拖动排序（会话列表拖动排序）：置顶区的项、组这一层、组里的会话（缩进的跟着父会话）在同一处里拖动调先后；
 * 键盘用「…」里的「移动」；状态筛选是「全部」、没有搜索词时才能拖（R5）。
 * 已结束（会话列表已结束分栏）：「全部」不含标了已结束的会话与组，「已结束」只列它们（同样分组、后结束的在上、不能拖）；
 * 行与组头「…」里一键标 / 取消，「普通会话」组头「⋯」里把一段时间没动的一次标完。
 * 搜索词、筛选与折叠是列表栏自己的状态：切换会话时不丢。
 */
export function SessionList({
  items,
  loading,
  error,
  hasMore,
  loadingMore,
  activeSessionId,
  live,
  filter,
  keyword,
  canCreate,
  createDisabledReason,
  onFilterChange,
  onKeywordChange,
  onLoadMore,
  onOpen,
  onCreate,
  onRename,
  onArchive,
  onDelete,
  countItems,
  onOpenRoom,
  agentNames = NO_AGENT_NAMES,
  source = "all",
  onSourceChange,
  larkAvailable = false,
  pins = [],
  onPin,
  onUnpin,
  collapseScope = "",
  onNewSessionInGroup,
  onOpenGroup,
  groupFallbacks,
  order,
  onReorder,
  onResetOrder,
  marks,
  marksReady = true,
  onUpdateMark,
  onEndMany,
  boardProjectId,
  projectName = (item) => item.project.name,
  leftProject,
  leftProjectCount = 0,
  onCollapse,
}: {
  items: SessionListItemDto[];
  /**
   * 没有最后一句时行里显示的项目名；缺省用本机项目名。一个目录可以关联多个项目，
   * 本机项目名只是第一个关联它的项目的名字，会话页传入按所属项目取的远程项目名。
   */
  projectName?(item: SessionListItemDto): string;
  /** 会话所属的项目已不在我的项目列表里（被移出或退出，项目成员与角色 4.6）：行里标「已不在项目里」。不传时不标。 */
  leftProject?(item: SessionListItemDto): boolean;
  /**
   * 所属项目已不在我的项目列表里的会话有几个（项目成员与角色 4.6）：有的时候显示「已不在的项目」入口，
   * 点开是 `left-projects` 筛选（跨项目的平铺列表）。
   */
  leftProjectCount?: number;
  /** 「运行中 / 需要我」计数用的列表（房间任务筛选下显示的是另一份列表）；缺省同 items。 */
  countItems?: SessionListItemDto[];
  /** 房间任务：回到讨论里对应的话题。 */
  onOpenRoom?(item: SessionListItemDto): void;
  /** 本机 Agent 的显示名（成员徽标、搜索命中提示用，主理会话成员栏 R2、R3）；缺的退回 agentId。 */
  agentNames?: ReadonlyMap<string, string>;
  /** 来源切换；不传 onSourceChange 时不显示切换（只看「全部」）。 */
  source?: SessionSource;
  onSourceChange?(source: SessionSource): void;
  /** 显示「Lark 看板」切换项：项目接了 Lark 看板，或列表里有挂在 Lark 行上的会话。 */
  larkAvailable?: boolean;
  /** 置顶（R8）；不传 onPin / onUnpin 时菜单里没有置顶。 */
  pins?: readonly SessionPinDto[];
  onPin?(kind: SessionPinKind, targetId: string): void;
  onUnpin?(kind: SessionPinKind, targetId: string): void;
  /** 折叠记忆按它分开记（当前项目）；空串不记。 */
  collapseScope?: string;
  /** 组头 [+]：在这条需求下开始会话。 */
  onNewSessionInGroup?(group: SourceGroup): void;
  /** 组头「打开需求」：SuDuo 需求详情 / Lark 行详情。 */
  onOpenGroup?(group: SourceGroup): void;
  /** 按需求 id（SuDuo 需求 / Lark 行）补的编号与标题。 */
  groupFallbacks?: ReadonlyMap<string, GroupFallback>;
  /** 记下的顺序（会话列表拖动排序，处 → 项）；缺省都按默认顺序。 */
  order?: ListOrder;
  /** 拖动或「移动」之后这一处的完整新顺序（含看不见的项）；不传时不能拖、没有「移动」。 */
  onReorder?(container: string, keys: string[]): void;
  /** 恢复默认顺序：一处（组内）或不给 container（全部）；不传时没有恢复入口。 */
  onResetOrder?(container?: string): void;
  /** 标记与备注（会话列表标记与备注卡片）；缺省都没有。 */
  marks?: SessionMarks;
  /** 标记读到了（成功或失败都算）：没读到之前不展开打开的会话所在的组与折叠，免得标记一到它又被收进「已完成」（复核 M1）。 */
  marksReady?: boolean;
  /** 改标记 / 备注（name：提示里用的名字）；不传时没有卡片与菜单入口。失败返回 null（页面已提示）。 */
  onUpdateMark?(kind: SessionMarkKind, targetId: string, change: UpdateSessionMarkRequest, name: string): Promise<UpdateSessionMarkResponse | null>;
  /** 把一批普通会话标为已结束（会话列表已结束分栏 4.3）；不传时「普通会话」组头没有这一项。 */
  onEndMany?(items: readonly SessionListItemDto[]): void;
  /** 组卡片读 Lark 行的看板状态用的项目（远程项目 id）。 */
  boardProjectId?: string;
  /** 收起会话列表栏（由会话页传入，在列表头部显示收起按钮）。 */
  onCollapse?(): void;
  loading: boolean;
  error: ReactNode | null;
  hasMore: boolean;
  loadingMore: boolean;
  activeSessionId: string | null;
  live: SessionLiveRunState | null;
  filter: SessionFilter;
  keyword: string;
  canCreate: boolean;
  createDisabledReason: string;
  onFilterChange(filter: SessionFilter): void;
  onKeywordChange(keyword: string): void;
  onLoadMore(): void;
  onOpen(item: SessionListItemDto): void;
  onCreate(): void;
  onRename(item: SessionListItemDto, title: string): void;
  onArchive(item: SessionListItemDto): void;
  onDelete(item: SessionListItemDto): void;
}) {
  const t = useT();
  const text = t.conversation.list;
  const touch = useTouchDevice();
  const phone = useLayoutTier() === "phone";
  const [renaming, setRenaming] = useState<string | null>(null);
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  // 正在改名时别的标签页切了语言：等改完再按新语言重建，免得改到一半的名字丢掉。
  useLossCheck(renaming !== null);
  const roomTasks = filter === "room-tasks";
  const leftProjects = filter === "left-projects";
  // 房间任务与「已不在的项目」都是平铺的按天列表，不按来源分组、不拖动排序。
  const flatList = roomTasks || leftProjects;
  // 分栏（会话列表已结束分栏 R2）：「全部」不含已结束的，「已结束」只含它们，「运行中」「需要我」都含。
  const view = sessionListViewOf(filter);
  const endedView = view === "ended";
  // 先定出当前来源与分栏下有资格显示的会话，再收拢（主理会话成员栏 R1.2）：
  // 同一份收拢结果用于高亮祖先行、状态筛选、搜索命中、折叠组汇总与拖动排序的可见键。
  const currentFold = flatList
    ? foldDelegated(items)
    : foldEligibleSessions(items, { source, view, ...(marks === undefined ? {} : { marks }) });
  const { visible, folded, ancestorOf } = currentFold;
  // 打开的是被收起的子会话时，高亮它对应的可见祖先行（R5.4）；子会话单独显示时不在 ancestorOf 里，高亮它自己。
  const highlightedSessionId = activeSessionId === null ? null : (ancestorOf.get(activeSessionId) ?? activeSessionId);
  const statuses = new Map(items.map((item) => [item.id, rowStatus(item, live)]));
  const statusOf = (item: SessionListItemDto): SessionUiStatus => statuses.get(item.id) ?? "idle";
  const titles = new Map(items.map((item) => [item.id, item.title]));
  const countSource = countItems ?? items;
  const countFilterSource: SessionSource = flatList ? "all" : source;
  // 「运行中 / 需要我」分栏的 view 是 both；当前视图恰好一致时直接复用 currentFold。
  const statusCountFold =
    countItems === undefined && !flatList && view === "both"
      ? currentFold
      : foldEligibleSessions(countSource, { source: countFilterSource, view: "both" });
  const countStatus = (item: SessionListItemDto) => statuses.get(item.id) ?? rowStatus(item, live);
  const runningCount = statusCountFold.visible.filter((item) =>
    matchesStatusWithFolded(item, statusCountFold.folded, (entry) => matchesFilter(countStatus(entry), "running")),
  ).length;
  const needsMeCount = statusCountFold.visible.filter((item) =>
    matchesStatusWithFolded(item, statusCountFold.folded, (entry) => matchesFilter(countStatus(entry), "needs-me")),
  ).length;

  // 拖完、移动完先按新顺序显示，不等页面把缓存改好（不然松手那一下会先弹回原位再跳过去）；
  // 页面给的顺序一变（保存成功、失败回滚、别处改了）就以页面的为准。
  const [pendingOrder, setPendingOrder] = useState<{ base: ListOrder | undefined; container: string; keys: readonly string[] } | null>(null);
  const effectiveOrder = pendingOrder !== null && pendingOrder.base === order ? withContainerOrder(order, pendingOrder.container, pendingOrder.keys) : order;

  const flatSearchHits = new Map<string, SessionListItemDto>();
  const roomVisible = flatList
    ? visible.filter((item) => {
        if (!matchesStatusWithFolded(item, folded, (entry) => matchesFilter(statusOf(entry), filter))) return false;
        const hitChild = findMatchedFoldedChild(item, folded, keyword);
        const selfMatched = matchesSearch(item, keyword);
        if (!selfMatched && hitChild === null) return false;
        if (hitChild !== null) flatSearchHits.set(item.id, hitChild);
        return true;
      })
    : [];
  const fallbackOption = groupFallbacks === undefined ? {} : { fallbacks: groupFallbacks };
  const markOption = marks === undefined ? {} : { marks };
  const model: SourceListModel | null = flatList
    ? null
    : buildSourceList(items, {
        source,
        pins,
        statusMatches: (item) => matchesFilter(statusOf(item), filter),
        keyword,
        view,
        folded: currentFold,
        ...fallbackOption,
        ...markOption,
        ...(effectiveOrder === undefined ? {} : { order: effectiveOrder }),
      });
  const searchHits: ReadonlyMap<string, SessionListItemDto> = flatList ? flatSearchHits : (model?.searchHits ?? new Map());
  // 「全部」里看不到的已结束的（同样的来源与搜索词）：搜到时提示「已结束里还有 n 个匹配」，全都结束了时说明去哪看（4.4）。
  const endedHere =
    view === "active" && marks !== undefined
      ? buildSourceList(items, { source, pins, statusMatches: () => true, keyword, view: "ended", ...fallbackOption, marks }).groups.reduce(
          (sum, group) => sum + group.items.length,
          0,
        )
      : 0;
  // 「已结束」旁的状态点：已结束分栏里有资格显示的会话（含其被收起的子会话）里最需要处理的（同组头汇总，4.1）。
  const endedAttentionFold =
    countItems === undefined && !flatList && view === "ended"
      ? currentFold
      : foldEligibleSessions(countSource, { source: countFilterSource, view: "ended", ...(marks === undefined ? {} : { marks }) });
  const endedAttention = groupAttention(
    endedAttentionFold.visible
      .flatMap((item) => [item, ...(endedAttentionFold.folded.get(item.id) ?? [])])
      .map(countStatus),
  );
  // 「运行中」「需要我」筛选或搜索时命中的组临时全部展开、不受 5 条限制（不改记住的折叠，R6）。
  const forceExpand = filter === "running" || filter === "needs-me" || keyword.trim() !== "";
  const pinned = new Set(pins.map(pinKey));
  // 能拖、有「移动」：状态筛选是「全部」、没有搜索词（只看到一部分时说不清落在完整列表的哪里，会话列表拖动排序 R5）；「已结束」里不能拖。
  const canReorder = onReorder !== undefined && model !== null && filter === "all" && !forceExpand;

  // 「已结束」里的折叠和「全部」分开记：在「全部」折了的组，到「已结束」里照样默认展开（会话列表已结束分栏 4.1）。
  const [activeCollapsed, setActiveCollapsed] = useCollapsedGroups(collapseScope);
  const [endedCollapsed, setEndedCollapsed] = useCollapsedGroups(collapseScope, "endedCollapsed");
  const collapsed = endedView ? endedCollapsed : activeCollapsed;
  const setGroupCollapsed = endedView ? setEndedCollapsed : setActiveCollapsed;
  // 筛选或搜索期间点组头只在这一轮里折叠，不写进记住的（换了筛选或搜索词就重新全部展开）。
  const temporaryScope = `${filter}\n${keyword.trim()}`;
  const [temporary, setTemporary] = useState<{ scope: string; keys: ReadonlySet<string> }>(() => ({ scope: temporaryScope, keys: new Set() }));
  const temporaryCollapsed = temporary.scope === temporaryScope ? temporary.keys : new Set<string>();
  const isGroupCollapsed = (key: string) => (forceExpand ? temporaryCollapsed.has(key) : collapsed.has(key));
  const toggleTemporary = (key: string) => {
    const next = new Set(temporaryCollapsed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setTemporary({ scope: temporaryScope, keys: next });
  };
  const toggleGroup = (key: string) => {
    if (forceExpand) toggleTemporary(key);
    else setGroupCollapsed(key, !collapsed.has(key));
  };
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(() => new Set());
  // 批量结束的对话框（4.3）。
  const [endStaleOpen, setEndStaleOpen] = useState(false);
  const toggleShowAll = (key: string, on: boolean) =>
    setShowAll((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  // 打开的会话（或其被收起子会话的祖先）在折叠的组里：展开这一组（每个会话在每一份折叠记忆里只做一次，之后人再折叠不拉回来）。
  // 排在 5 条之后的不靠这里：渲染时把它所在组的显示条数放宽到包含它，之后被挤到后面也看得见（R6）。
  const activeSpot = model === null || highlightedSessionId === null ? null : locateSession(model, highlightedSessionId);
  const revealed = useRef<string | null>(null);
  const activeGroupKey = activeSpot?.key ?? null;
  useEffect(() => {
    // 标记读到之前不展开：它可能马上被挪到另一栏（复核 M1）。筛选或搜索时本来就全部展开，不写记住的折叠。
    // 按折叠记忆分开记：「全部」与「运行中 / 需要我」共用一份，在它们之间切换不再展开一次（已结束分栏复核 M2）。
    const revealKey = `${endedView ? "ended" : "active"}\n${highlightedSessionId ?? ""}`;
    if (!marksReady || forceExpand || highlightedSessionId === null || activeGroupKey === null || revealed.current === revealKey) return;
    revealed.current = revealKey;
    if (collapsed.has(activeGroupKey)) setGroupCollapsed(activeGroupKey, false);
    // 只看选中会话所在的组；折叠状态的变化不该重新触发。
  }, [highlightedSessionId, activeGroupKey, marksReady, endedView, forceExpand]);

  // 置顶 / 取消、「移动」后行或组会挪到别处，原来的「…」按钮没了或挪了位置：等置顶列表或顺序变了，把焦点放到挪过去之后的「…」上
  // （否则菜单关闭时焦点落回页面开头，用键盘的人要从头 Tab）。
  const navRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusAfterChange = useRef<{ selector: string; at: number } | null>(null);
  const pinsKey = pins.map(pinKey).join("\n");
  const doneMarksKey = marks === undefined ? "" : [...marks.values()].filter((entry) => entry.mark === "done").map(pinKey).sort().join("\n");
  const orderKey = effectiveOrder === undefined ? "" : [...effectiveOrder].map(([container, keys]) => `${container}=${keys.join(",")}`).join("\n");
  useEffect(() => {
    const pending = focusAfterChange.current;
    if (pending === null) return;
    focusAfterChange.current = null;
    // 过了好一阵才变（不是这次操作带来的）就不抢焦点。
    if (Date.now() - pending.at > 3_000) return;
    // 原来的按钮没了（恢复默认后「排序」与普通会话组的「⋯」会消失，复核 L6）：放到列表标题上，不落回页面开头。
    // 选到的是按钮里的文字（分栏名）时聚焦它所在的按钮。
    const found = navRef.current?.querySelector<HTMLElement>(pending.selector);
    (found?.closest<HTMLElement>("button") ?? found ?? titleRef.current)?.focus();
  }, [pinsKey, orderKey, doneMarksKey]);
  const togglePin = (kind: SessionPinKind, targetId: string, isPinned: boolean, focusSelector: string) => {
    if (onPin === undefined || onUnpin === undefined) return;
    focusAfterChange.current = { selector: focusSelector, at: Date.now() };
    if (isPinned) onUnpin(kind, targetId);
    else onPin(kind, targetId);
  };
  const menuTrigger = (scope: string) => `${scope} button[aria-haspopup="menu"]`;
  const attr = (value: string) => value.replace(/["\\]/gu, (char) => `\\${char}`);
  const rowScope = (id: string) => `[data-testid="session-row"][data-session-id="${attr(id)}"]`;
  const groupScope = (key: string) => `[data-testid="session-group"][data-group-key="${attr(key)}"] > div`;
  const filterTab = (value: SessionFilter) => `[data-session-filter="${value}"]`;
  /**
   * 改了已结束之后焦点放哪（会话列表已结束分栏 4.2）：还在这一栏就回到它的「…」；挪去了另一栏就放到那一栏的分栏名上，不落回页面开头。
   * stays：改完它还在这一栏里。
   */
  const focusAfterEnded = (stays: boolean, endedNow: boolean, menuSelector: string) => {
    focusAfterChange.current = { selector: stays ? menuSelector : filterTab(endedNow ? "ended" : "all"), at: Date.now() };
  };

  // ── 顺序 ──
  /** 一处正在显示的项（菜单里的「上移 / 下移」取看得见的相邻项、读屏报第几位）；每次渲染算一次。 */
  const visibleKeyCache = new Map<string, { list: string[]; set: ReadonlySet<string> }>();
  const visibleOf = (container: string) => {
    let entry = visibleKeyCache.get(container);
    if (entry === undefined) {
      const list = model === null ? [] : containerKeys(model, container);
      entry = { list, set: new Set(list) };
      visibleKeyCache.set(container, entry);
    }
    return entry;
  };
  const visibleKeysOf = (container: string): string[] => visibleOf(container).list;
  /**
   * 一处的完整顺序（写入用）：不带筛选的模型——来源「全部」、不按状态筛、没有关键字（R3）；
   * 再把记下顺序里这会儿置顶着（不在这一处）的项按原位置放回去（复核 M1），取消置顶后回到原位。置顶区本身不放回：取消置顶的再置顶排最上面。
   */
  // 不带标记：标了已完成的不在这一处显示，但在完整顺序里照常占着自己的位置，取消后回到原位（会话列表标记与备注卡片 R4，复核 L3）。
  // 判定记下的键还算不算这一处的用完整 items：暂时被收起的子会话键也保留，再次单独显示时回到原位（不渲染成拖动目标）。
  const fullKeysOf = (container: string): string[] =>
    keepHidden(
      containerKeys(
        buildSourceList(items, {
          source: "all",
          pins,
          statusMatches: () => true,
          keyword: "",
          ...fallbackOption,
          ...(effectiveOrder === undefined ? {} : { order: effectiveOrder }),
        }),
        container,
      ),
      effectiveOrder?.get(container),
      stillInContainer(items, container),
    );
  /**
   * 看得见的行在完整顺序里占哪一格（已结束分栏复核 M1）：父会话结束了、子会话（接着做 / 委派）没结束时，「全部」里子会话是顶层行，
   * 完整顺序里它挂在父会话下面、不单独占位（记过顺序后显示时也落在父会话那一格，orderGroupSessions）。挪它就是挪父会话那一格。
   */
  const sessionById = new Map(items.map((item) => [item.id, item]));
  const anchorIn = (full: ReadonlySet<string>, key: string): string => {
    if (full.has(key) || !key.startsWith("session:")) return key;
    const seen = new Set<string>();
    let current = sessionById.get(key.slice("session:".length));
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      if (full.has(sessionItemKey(current.id))) return sessionItemKey(current.id);
      current = current.parentSessionId == null ? undefined : sessionById.get(current.parentSessionId);
    }
    return key;
  };
  /**
   * 挪动的底稿：以看得见的先后为准，看不见的（已结束、别的来源、置顶着的、被收起但记过位置的子会话）按完整顺序里的位置插回去（已结束分栏复核 M1）。
   * 没拖过时两边的默认顺序可能对不上——组按看得见的会话算最近活动、子会话按自己的时间排——直接在完整顺序上挪会挪反或不动。
   */
  const baseKeysOf = (container: string): string[] => {
    const full = fullKeysOf(container);
    const present = new Set(full);
    const shown = [...new Set(visibleKeysOf(container).map((key) => anchorIn(present, key)))];
    return keepHidden(shown, full, () => true);
  };
  const reorder = (container: string, activeKey: string, overKey: string): string[] | null => {
    if (onReorder === undefined) return null;
    const base = baseKeysOf(container);
    const present = new Set(base);
    const next = moveKey(base, anchorIn(present, activeKey), anchorIn(present, overKey));
    if (next === null) return null;
    setPendingOrder({ base: order, container, keys: next });
    onReorder(container, next);
    return next;
  };
  const hasStoredOrder = (container: string) => (effectiveOrder?.get(container)?.length ?? 0) > 0;
  const resetOrder = (container?: string) => {
    if (onResetOrder === undefined) return;
    setPendingOrder(null);
    // 恢复后焦点回到原来的「⋯」/「排序」；它们可能跟着消失，那就放到列表标题上（复核 L6）。
    const group = container?.startsWith("group:") === true ? container.slice("group:".length) : null;
    focusAfterChange.current = {
      selector: group === null || source === "general" ? '[data-testid="session-order-menu"]' : menuTrigger(groupScope(group)),
      at: Date.now(),
    };
    onResetOrder(container);
  };
  /** 「移动」子菜单（R7）：只在能拖的地方、且这一项在这一处里看得见（顶层项）。 */
  const moveAction = (container: string, key: string, focusSelector: string, onMoved?: (next: readonly string[]) => void): MoveAction | undefined => {
    if (!canReorder) return undefined;
    const visible = visibleKeysOf(container);
    const index = visible.indexOf(key);
    if (index < 0) return undefined;
    const run = (overKey: string | undefined) => {
      if (overKey === undefined) return;
      focusAfterChange.current = { selector: focusSelector, at: Date.now() };
      const next = reorder(container, key, overKey);
      if (next !== null) onMoved?.(next);
    };
    return {
      canUp: index > 0,
      canDown: index < visible.length - 1,
      toTop: () => run(baseKeysOf(container)[0]),
      up: () => run(visible[index - 1]),
      down: () => run(visible[index + 1]),
    };
  };

  const pinAction = (item: SessionListItemDto): RowPinAction | undefined => {
    if (onPin === undefined || onUnpin === undefined || item.roomTask != null) return undefined;
    const { kind, targetId } = pinTargetOf(item);
    const isPinned = pinned.has(`${kind}:${targetId}`);
    const label =
      kind === "session" ? (isPinned ? text.row.unpin : text.row.pin) : isPinned ? text.row.unpinRequirement : text.row.pinRequirement;
    return {
      pinned: isPinned,
      label,
      onSelect: () => togglePin(kind, targetId, isPinned, menuTrigger(rowScope(item.id))),
    };
  };

  /** 会话的卡片（会话列表标记与备注卡片 4.5）：房间任务没有。 */
  const rowCard = (item: SessionListItemDto): RowCard | undefined => {
    if (onUpdateMark === undefined || item.roomTask != null) return undefined;
    const group = sourceGroupOf(item);
    const owner = group.kind === "general" ? undefined : groupsByKey.get(sourceGroupKey(group.kind, group.targetId));
    const current = marks?.get(sessionItemKey(item.id));
    const groupEnded = group.kind !== "general" && marks?.get(sourceGroupKey(group.kind, group.targetId))?.mark === "done";
    return {
      hoverEnabled: hasMarkContent(current) && dragging === null && renaming !== item.id,
      groupName: owner === undefined ? null : groupLabel(owner, text).name,
      ended: current?.mark === "done",
      groupEnded,
      onUpdate: (change) => {
        if (change.mark !== undefined && (change.mark === "done") !== (current?.mark === "done")) {
          // 标成已结束 / 取消后行可能挪去另一栏，卡片跟着关：焦点放到它去的那一栏上，还在这一栏就回到它的「…」（复核 M3）。
          const endedNow = change.mark === "done" || groupEnded;
          focusAfterEnded(view === "both" || endedView === endedNow, endedNow, menuTrigger(rowScope(item.id)));
        }
        return onUpdateMark("session", item.id, change, item.title || t.conversation.untitled);
      },
    };
  };

  const renderRow = (item: SessionListItemDto, nested: boolean, place?: RowPlace) => {
    const pin = pinAction(item);
    const move = place === undefined || nested ? undefined : moveAction(place.container, sessionItemKey(item.id), menuTrigger(rowScope(item.id)), place.onMoved);
    const card = rowCard(item);
    const mark = marks?.get(sessionItemKey(item.id));
    const searchHit = searchHits.get(item.id);
    const group = sourceGroupOf(item);
    const ownerGroup = group.kind === "general" ? undefined : groupsByKey.get(sourceGroupKey(group.kind, group.targetId));
    const mobileSubtitle =
      item.roomTask != null
        ? item.roomTask.roomName
        : ownerGroup !== undefined
          ? (sourceGroupNumber(ownerGroup) ?? groupLabel(ownerGroup, text).name)
          : t.conversation.mobile.list.projectSession;
    return (
      <SessionRow
        key={item.id}
        item={item}
        nested={nested}
        parentLabel={parentLabelOf(item, titles, t)}
        status={statusOf(item)}
        pending={pendingApprovalCount(item, live)}
        active={item.id === highlightedSessionId}
        projectName={projectName(item)}
        leftProject={leftProject?.(item) === true}
        agentNames={agentNames}
        renaming={renaming === item.id}
        onOpen={() => onOpen(item)}
        onStartRename={() => setRenaming(item.id)}
        onRename={(title) => {
          setRenaming(null);
          if (title !== item.title) onRename(item, title);
        }}
        onCancelRename={() => setRenaming(null)}
        onArchive={() => onArchive(item)}
        onDelete={() => onDelete(item)}
        phone={phone}
        mobileSubtitle={mobileSubtitle}
        swipeOpen={phone && openSwipeId === item.id}
        onSwipeOpenChange={(open) => setOpenSwipeId((current) => (open ? item.id : current === item.id ? null : current))}
        {...(searchHit === undefined ? {} : { searchHit, onOpenHit: () => onOpen(searchHit) })}
        {...(pin === undefined ? {} : { pin })}
        {...(move === undefined ? {} : { move })}
        {...(place === undefined || nested || phone ? {} : { drag: place.drag })}
        {...(onOpenRoom === undefined || item.roomTask == null ? {} : { onOpenRoom: () => onOpenRoom(item) })}
        {...(mark === undefined ? {} : { mark })}
        {...(card === undefined ? {} : { card })}
        showEnded={view === "both"}
      />
    );
  };

  /**
   * 一处里的会话行：每个顶层行连同缩进在它下面的子会话是一块，整块跟着拖（R1）。
   * 能拖的只有这一处里看得见的顶层行；按天分段时父会话在别的段里的行不算（它在整组里是子会话）。
   */
  const renderBlocks = (entries: Array<{ item: SessionListItemDto; nested: boolean }>, container: string, onMoved?: (id: string, next: readonly string[]) => void) =>
    toBlocks(entries).map((block) => {
      const key = sessionItemKey(block.head.id);
      const movable = !phone && canReorder && renaming !== block.head.id && visibleOf(container).set.has(key);
      return (
        <SortableItem key={block.head.id} id={sortableId(container, key)} disabled={!movable}>
          {(drag) => (
            <li ref={drag.nodeRef} style={drag.style} className="list-none">
              <ul className={cn("m-0 flex list-none flex-col p-0", phone ? "divide-y divide-border" : "gap-0.5")}>
                {block.rows.map(({ item, nested }) =>
                  renderRow(item, nested, {
                    container,
                    drag,
                    ...(onMoved === undefined ? {} : { onMoved: (next: readonly string[]) => onMoved(item.id, next) }),
                  }),
                )}
              </ul>
            </li>
          )}
        </SortableItem>
      );
    });
  const blockIds = (entries: Array<{ item: SessionListItemDto; nested: boolean }>, container: string) =>
    toBlocks(entries).map((block) => sortableId(container, sessionItemKey(block.head.id)));

  const renderDays = (list: readonly SessionListItemDto[], container?: string) =>
    groupByDay(list, t).map((group) => {
      const entries = nestByParent(group.items);
      return (
        <section key={group.label} className={cn("mt-2 flex flex-col", phone ? "gap-1.5" : "gap-0.5")} aria-label={group.label}>
          <h3 className="m-0 px-2 pb-1 text-caption font-medium text-subtle-foreground">{group.label}</h3>
          <ul
            className={cn(
              "m-0 flex list-none flex-col p-0",
              phone ? "divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" : "gap-0.5",
            )}
          >
            {container === undefined ? entries.map(({ item, nested }) => renderRow(item, nested)) : renderBlocks(entries, container)}
          </ul>
        </section>
      );
    });

  /** container 为 null：不能拖的组（「已结束」里，会话列表已结束分栏 R4）。 */
  const renderGroup = (group: SourceGroup, container: string | null) => {
    const isCollapsed = isGroupCollapsed(group.key);
    const entries = nestByParent(group.items);
    const expandedAll = forceExpand || showAll.has(group.key);
    // 选中的会话排在 5 条之后时，至少显示到它（R6）。
    const activeIndex = activeSpot !== null && activeSpot.key === group.key ? activeSpot.index : -1;
    const shown = expandedAll ? entries : entries.slice(0, Math.max(GROUP_PREVIEW_LIMIT, activeIndex + 1));
    const hidden = entries.length - shown.length;
    const { number, title, name } = groupLabel(group, text);
    const attention = isCollapsed
      ? groupAttention(group.items.flatMap((item) => [item, ...(folded.get(item.id) ?? [])]).map(statusOf))
      : null;
    const isPinned = pinned.has(group.key);
    const requirementGroup = group.kind !== "general" && group.targetId !== null;
    const pinKind = group.kind === "general" ? null : group.kind;
    const canPin = requirementGroup && onPin !== undefined && onUnpin !== undefined;
    const move = container === null ? undefined : moveAction(container, group.key, menuTrigger(groupScope(group.key)));
    const rowContainer = groupContainer(group.key);
    // 「已结束」里不能拖，也就没有组内恢复（已结束分栏复核 L1）。
    const canResetGroup = container !== null && onResetOrder !== undefined && hasStoredOrder(rowContainer);
    // 需求组能标记、写备注（会话列表标记与备注卡片 R2）；「普通会话」组没有。
    const markKind = group.kind === "general" || group.targetId === null ? null : group.kind;
    const markUpdater = markKind === null || group.targetId === null || onUpdateMark === undefined ? undefined : onUpdateMark;
    const mark = marks?.get(group.key);
    const groupEnded = mark?.mark === "done";
    const updateGroupMark =
      markUpdater === undefined || markKind === null || group.targetId === null
        ? undefined
        : (change: UpdateSessionMarkRequest) => {
            if (change.mark !== undefined && (change.mark === "done") !== groupEnded) {
              // 标成已结束 / 取消后组可能挪去另一栏，卡片跟着关：焦点放到它去的那一栏上，还在这一栏就回到它的「⋯」（复核 M3）。
              // 「已结束」里取消整组的，组里自己标了的会话还在，组也就还在。
              const endedNow = change.mark === "done";
              const stays = view === "both" || (endedView ? endedNow || group.items.some((item) => marks?.get(sessionItemKey(item.id))?.mark === "done") : !endedNow);
              focusAfterEnded(stays, endedNow, menuTrigger(groupScope(group.key)));
            }
            return markUpdater(markKind, group.targetId ?? "", change, name);
          };
    // 「普通会话」组头「⋯」里把一段时间没动的标为已结束（4.3）：只在「全部」里。
    const canEndStale = group.kind === "general" && view === "active" && onEndMany !== undefined;
    // 「普通会话」组原来没有「⋯」：有「移动」或拖过（能恢复）时才有（会话列表拖动排序 D6）。
    const hasMenu = (requirementGroup && (onOpenGroup !== undefined || canPin || markUpdater !== undefined)) || move !== undefined || canResetGroup || canEndStale;
    const hasActions = (requirementGroup && onNewSessionInGroup !== undefined) || hasMenu;
    // 「移动」把行挪到 5 条之后：展开这一组，挪过去的行看得见、焦点也落得下。
    const revealMoved = (id: string, next: readonly string[]) => {
      if (expandedAll) return;
      const index = nestByParent(orderGroupSessions(group.items, next, items)).findIndex((entry) => entry.item.id === id);
      if (index >= shown.length) toggleShowAll(group.key, true);
    };
    const renderHeader = (drag: DragHandle, card: MarkCardHandle | null) => (
            <div className="group/header relative flex items-center rounded-md hover:bg-muted" {...card?.anchorProps}>
              <button
                ref={drag.activatorRef}
                type="button"
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  // 悬停时右边浮出 [+] [⋯]：让出它们的位置，标题与标记小标签往左缩，不被压住（会话列表标记与备注卡片 4.2）。
                  hasActions && "group-focus-within/header:pr-14 group-hover/header:pr-14 group-has-[[data-state=open]]/header:pr-14 touch:pr-14 max-md:min-h-11 max-md:pr-24",
                )}
                aria-expanded={!isCollapsed}
                onClick={() => toggleGroup(group.key)}
                data-testid="session-group-toggle"
                {...drag.activatorProps}
              >
                <GroupHeaderLabel
                  collapsed={isCollapsed}
                  attention={attention}
                  number={number}
                  title={title}
                  showEnded={view === "both"}
                  {...(mark === undefined ? {} : { mark })}
                  {...(card === null ? {} : { titleHoverProps: card.hoverProps })}
                />
                <span
                  className={cn(
                    "ml-auto shrink-0 pl-1 text-caption text-subtle-foreground",
                    // 菜单开着时（鼠标移进了子菜单）「⋯」还显示着，数量也要让开（位置由上面的右内边距让出）。
                    hasActions && "group-focus-within/header:hidden group-hover/header:hidden group-has-[[data-state=open]]/header:hidden touch:hidden max-md:hidden",
                  )}
                  aria-hidden="true"
                >
                  {group.items.length}
                </span>
                <span className="sr-only">{text.group.count(group.items.length)}</span>
              </button>
              {hasActions ? (
                <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 group-focus-within/header:opacity-100 group-hover/header:opacity-100 has-[[data-state=open]]:opacity-100 touch:opacity-100 max-md:opacity-100">
                  {!requirementGroup || onNewSessionInGroup === undefined ? null : (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="max-md:size-11"
                      aria-label={text.group.newSession(name)}
                      title={text.group.newSession(name)}
                      disabled={!canCreate}
                      disabledReason={canCreate ? undefined : createDisabledReason}
                      onClick={() => onNewSessionInGroup(group)}
                      data-testid="session-group-new"
                    >
                      <PlusIcon />
                    </Button>
                  )}
                  {hasMenu ? (
                    <AdaptiveMenu modal={false}>
                      <AdaptiveMenuTrigger asChild>
                        <button
                          ref={card?.triggerRef}
                          type="button"
                          className="inline-flex size-6 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:size-11"
                          aria-label={text.group.moreActions(name)}
                        >
                          <MoreHorizontalIcon className="size-4" />
                        </button>
                      </AdaptiveMenuTrigger>
                      <AdaptiveMenuContent align="end" className="w-48" title={name} {...card?.menuContentProps}>
                        {!canPin || pinKind === null || group.targetId === null ? null : (
                          <AdaptiveMenuItem
                            onSelect={() => {
                              const targetId = group.targetId;
                              if (targetId === null) return;
                              togglePin(pinKind, targetId, isPinned, menuTrigger(groupScope(group.key)));
                            }}
                          >
                            {isPinned ? <PinOffIcon /> : <PinIcon />}
                            {isPinned ? text.group.unpin : text.group.pin}
                          </AdaptiveMenuItem>
                        )}
                        {updateGroupMark === undefined ? null : (
                          <AdaptiveMenuItem onSelect={() => void updateGroupMark({ mark: groupEnded ? null : "done" })} data-testid="session-group-end">
                            {groupEnded ? <Undo2Icon /> : <SquareCheckIcon />}
                            {groupEnded ? text.ended.unend : text.ended.end}
                          </AdaptiveMenuItem>
                        )}
                        {card === null ? null : (
                          <AdaptiveMenuItem onSelect={card.openFromMenu} data-testid="session-open-card">
                            <StickyNoteIcon />
                            {text.row.openCard}
                          </AdaptiveMenuItem>
                        )}
                        {move === undefined ? null : <MoveSubmenu move={move} />}
                        {!requirementGroup || onOpenGroup === undefined ? null : (
                          <AdaptiveMenuItem onSelect={() => onOpenGroup(group)}>
                            <ExternalLinkIcon />
                            {text.group.openRequirement}
                          </AdaptiveMenuItem>
                        )}
                        {canResetGroup ? (
                          <AdaptiveMenuItem onSelect={() => resetOrder(rowContainer)} data-testid="session-group-reset-order">
                            <RotateCcwIcon />
                            {text.order.resetGroup}
                          </AdaptiveMenuItem>
                        ) : null}
                        {canEndStale ? (
                          <AdaptiveMenuItem onSelect={() => setEndStaleOpen(true)} data-testid="session-group-end-stale">
                            <SquareCheckIcon />
                            {text.ended.endStale}
                          </AdaptiveMenuItem>
                        ) : null}
                      </AdaptiveMenuContent>
                    </AdaptiveMenu>
                  ) : null}
                </div>
              ) : null}
            </div>
    );
    const header = (drag: DragHandle) =>
      updateGroupMark === undefined ? (
        renderHeader(drag, null)
      ) : (
        <MarkCard
          hoverEnabled={hasMarkContent(mark) && dragging === null}
          label={text.card.label(name)}
          content={(control) => (
            <GroupCardContent
              group={group}
              number={number}
              title={title}
              mark={mark}
              counts={groupMarkCounts(group.members, statusOf, marks)}
              boardProjectId={boardProjectId}
              {...(onOpenGroup === undefined ? {} : { onOpenRequirement: () => onOpenGroup(group) })}
              onUpdate={updateGroupMark}
              control={control}
            />
          )}
        >
          {(card) => renderHeader(drag, card)}
        </MarkCard>
      );
    const body = (drag: DragHandle) => (
          <section
            ref={drag.nodeRef}
            style={drag.style}
            className="mt-1 flex flex-col gap-0.5"
            aria-label={name}
            data-testid="session-group"
            data-group-key={group.key}
            data-collapsed={isCollapsed ? "true" : "false"}
          >
            {header(drag)}
            {isCollapsed ? null : (
              <>
                {container === null ? (
                  <ul
                    className={cn(
                      "m-0 flex list-none flex-col p-0",
                      phone ? "divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" : "gap-0.5 pl-3",
                    )}
                  >
                    {shown.map(({ item, nested }) => renderRow(item, nested))}
                  </ul>
                ) : (
                  <SortableContext id={rowContainer} items={blockIds(shown, rowContainer)} strategy={verticalListSortingStrategy}>
                    <ul
                      className={cn(
                        "m-0 flex list-none flex-col p-0",
                        phone ? "divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" : "gap-0.5 pl-3",
                      )}
                    >
                      {renderBlocks(shown, rowContainer, revealMoved)}
                    </ul>
                  </SortableContext>
                )}
                {hidden > 0 ? (
                  <button
                    type="button"
                    className="ml-5 self-start rounded-sm px-2 py-1 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => toggleShowAll(group.key, true)}
                    data-testid="session-group-more"
                  >
                    {text.group.showMore(hidden)}
                  </button>
                ) : !forceExpand && showAll.has(group.key) && entries.length > GROUP_PREVIEW_LIMIT ? (
                  <button
                    type="button"
                    className="ml-5 self-start rounded-sm px-2 py-1 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => toggleShowAll(group.key, false)}
                  >
                    {text.group.showLess}
                  </button>
                ) : null}
              </>
            )}
          </section>
    );
    if (container === null) return <StaticItem key={group.key}>{body}</StaticItem>;
    return (
      <SortableItem key={group.key} id={sortableId(container, group.key)} disabled={!canReorder || phone}>
        {body}
      </SortableItem>
    );
  };

  // ── 拖动（@dnd-kit）：一个 DndContext 包住列表，每一处一个 SortableContext；只认同一处的落点 ──
  // 不用键盘拖动：整行是「打开会话」按钮，空格 / 回车已被占用，键盘用「移动」菜单（D7）。
  // 拖完那次 click 不用自己吞：传感器拖起来之后会在 document 捕获阶段拦掉随后的 click（松手不会打开会话 / 折叠组）。
  // 触屏上由 TouchSensor 按住 250ms 触发，轻扫仍是滚动；同时保留「…」菜单里的「移动」。
  const sensors = useDragSensors();
  const [dragging, setDragging] = useState<{ container: string; key: string } | null>(null);
  const groupsByKey = new Map(model === null ? [] : allGroupsOf(model).map((group) => [group.key, group]));
  const describeKey = (key: string): string => {
    if (key.startsWith("session:")) {
      const title = titles.get(key.slice("session:".length));
      return title === undefined ? text.order.drag.fallbackItem : title || t.conversation.untitled;
    }
    const group = groupsByKey.get(key);
    return group === undefined ? text.order.drag.fallbackItem : groupLabel(group, text).name;
  };
  const describeId = (id: UniqueIdentifier) => {
    const parsed = parseSortableId(id);
    return parsed === null ? text.order.drag.fallbackItem : describeKey(parsed.key);
  };
  /** 落点在同一处里时，它在这一处看得见的项里排第几（从 1 数）与一共几项。 */
  const placeOf = (activeId: UniqueIdentifier, overId: UniqueIdentifier | undefined) => {
    const active = parseSortableId(activeId);
    const over = overId === undefined ? null : parseSortableId(overId);
    if (active === null || over === null || over.container !== active.container) return null;
    const visible = visibleKeysOf(over.container);
    const index = visible.indexOf(over.key);
    return index < 0 ? null : { position: index + 1, total: visible.length, same: over.key === active.key };
  };
  const drag = text.order.drag;
  const announcements: Announcements = {
    onDragStart: ({ active }) => drag.pickedUp(describeId(active.id)),
    onDragOver: ({ active, over }) => {
      const place = placeOf(active.id, over?.id);
      return place === null ? drag.overNone(describeId(active.id)) : drag.over(describeId(active.id), place.position, place.total);
    },
    onDragEnd: ({ active, over }) => {
      const place = placeOf(active.id, over?.id);
      if (place === null) return drag.cancelled(describeId(active.id));
      return place.same ? drag.droppedUnchanged(describeId(active.id)) : drag.dropped(describeId(active.id), place.position, place.total);
    },
    onDragCancel: ({ active }) => drag.cancelled(describeId(active.id)),
  };
  const onDragStart = (event: DragStartEvent) => setDragging(parseSortableId(event.active.id));
  const onDragEnd = (event: DragEndEvent) => {
    setDragging(null);
    const active = parseSortableId(event.active.id);
    const over = event.over === null ? null : parseSortableId(event.over.id);
    // 落在别处（没有落点）或别的处：放回原位，不保存（R2）。
    if (active === null || over === null || over.container !== active.container || over.key === active.key) return;
    reorder(active.container, active.key, over.key);
  };
  const renderDragPreview = () => {
    if (dragging === null) return null;
    // 行显示行本身；组只显示组头（长组整块跟着走太占地方）。
    if (dragging.key.startsWith("session:")) {
      const item = visible.find((entry) => sessionItemKey(entry.id) === dragging.key);
      if (item === undefined) return null;
      return (
        <ul className="m-0 list-none rounded-md bg-card p-0 shadow-lg ring-1 ring-border">
          <SessionRow
            item={item}
            nested={false}
            parentLabel={null}
            status={statusOf(item)}
            pending={pendingApprovalCount(item, live)}
            active={item.id === highlightedSessionId}
            projectName={projectName(item)}
            agentNames={agentNames}
            renaming={false}
            preview
            onOpen={noop}
            onStartRename={noop}
            onRename={noop}
            onCancelRename={noop}
            onArchive={noop}
            onDelete={noop}
          />
        </ul>
      );
    }
    const group = groupsByKey.get(dragging.key);
    if (group === undefined) return null;
    const { number, title } = groupLabel(group, text);
    return (
      <div className="flex items-center gap-1.5 rounded-md bg-card px-2 py-1.5 shadow-lg ring-1 ring-border">
        <GroupHeaderLabel collapsed={isGroupCollapsed(group.key)} attention={null} number={number} title={title} />
        <span className="ml-auto shrink-0 pl-1 text-caption text-subtle-foreground">{group.items.length}</span>
      </div>
    );
  };

  const modelEmpty = model !== null && model.pinned.length === 0 && model.groups.length === 0;
  const hasPinnedArea = model !== null && model.pinned.length > 0;
  const hasRestArea = model !== null && model.groups.length > 0;
  const sourceEmpty = source === "all" ? null : text.empty[source];
  const generalFlat = source === "general" ? (model?.groups.flatMap((group) => group.items) ?? []) : [];
  const generalContainer = groupContainer("general");
  const generalByDay = generalSplitsByDay(effectiveOrder);

  return (
    <nav ref={navRef} className="@container/rail flex h-full min-h-0 flex-col" aria-label={text.label} data-testid="sessions-rail">
      {phone ? (
        <div className="shrink-0 border-b border-border bg-card px-3 py-1.5">
          <div
            role="tablist"
            aria-label={text.filtersLabel}
            data-testid="mobile-session-filters"
            className="flex items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {(
              [
                { value: "all" as const, label: text.filters.all },
                { value: "running" as const, label: runningCount > 0 ? text.filters.runningCount(runningCount) : text.filters.running },
                { value: "needs-me" as const, label: needsMeCount > 0 ? text.filters.needsMeCount(needsMeCount) : text.filters.needsMe },
                { value: "ended" as const, label: text.filters.ended, dot: endedAttention },
                { value: "room-tasks" as const, label: text.filters.roomTasks },
              ] as Array<{ value: SessionFilter; label: string; dot?: Extract<SessionUiStatus, "approval" | "error" | "running"> | null }>
            ).map((tab) => {
              const selected = filter === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-session-filter={tab.value}
                  data-testid="mobile-session-filter-pill"
                  onClick={() => onFilterChange(tab.value)}
                  className="inline-flex min-h-11 shrink-0 items-center py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "inline-flex h-8 items-center gap-1.5 rounded-full border px-3.5 text-small font-medium transition-colors",
                      selected
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-card text-muted-foreground active:bg-muted",
                    )}
                  >
                    {tab.label}
                    {tab.dot !== undefined && tab.dot !== null ? (
                      <span className="inline-flex" data-testid="session-ended-attention" data-status={tab.dot}>
                        <SessionStatusDot status={tab.dot} />
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
            {leftProjectCount > 0 || leftProjects ? (
              <button
                type="button"
                aria-pressed={leftProjects}
                data-testid="session-list-left-projects"
                onClick={() => onFilterChange(leftProjects ? "all" : "left-projects")}
                className="inline-flex min-h-11 shrink-0 items-center py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  className={cn(
                    "inline-flex h-8 items-center rounded-full border px-3.5 text-small font-medium",
                    leftProjects ? "border-foreground bg-foreground text-background" : "border-border bg-card text-muted-foreground",
                  )}
                >
                  {leftProjects ? t.projectMembers.sessions.back : t.projectMembers.sessions.entry(leftProjectCount)}
                </span>
              </button>
            ) : null}
          </div>
          {keyword.trim() !== "" || source !== "all" ? (
            <div className="mt-1 flex items-center gap-2 pb-1 text-caption text-muted-foreground" data-testid="mobile-session-active-filter">
              <span className="min-w-0 flex-1 truncate">
                {[
                  source === "all" ? null : source === "general" ? text.sources.general : source === "lark" ? t.larkBoard.source.lark : t.larkBoard.source.suduo,
                  keyword.trim() === "" ? null : `“${keyword.trim()}”`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <button
                type="button"
                className="shrink-0 rounded-sm px-2 py-1 text-caption font-medium text-primary-text active:bg-muted"
                onClick={() => {
                  onKeywordChange("");
                  onSourceChange?.("all");
                }}
              >
                {t.conversation.mobile.list.activeFilterClear}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
        <h2 ref={titleRef} tabIndex={-1} className="m-0 flex-1 text-body font-semibold text-foreground outline-none">
          {text.title}
        </h2>
        {onResetOrder === undefined || (effectiveOrder?.size ?? 0) === 0 ? null : (
          <AdaptiveMenu modal={false}>
            <AdaptiveMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" type="button" aria-label={text.order.menu} title={text.order.menu} data-testid="session-order-menu">
                <ArrowUpDownIcon />
              </Button>
            </AdaptiveMenuTrigger>
            <AdaptiveMenuContent align="end" className="w-52">
              {/* 「普通会话」切换项平铺、没有组头：这里给它的组内恢复（复核 L5）。 */}
              {source === "general" && hasStoredOrder(generalContainer) ? (
                <AdaptiveMenuItem onSelect={() => resetOrder(generalContainer)} data-testid="session-order-reset-general">
                  <RotateCcwIcon />
                  {text.order.resetGeneral}
                </AdaptiveMenuItem>
              ) : null}
              <AdaptiveMenuItem onSelect={() => resetOrder()} data-testid="session-order-reset-all">
                <RotateCcwIcon />
                {text.order.resetAll}
              </AdaptiveMenuItem>
            </AdaptiveMenuContent>
          </AdaptiveMenu>
        )}
        <Button
          size="sm"
          variant="primary"
          data-testid="new-session"
          disabled={!canCreate}
          disabledReason={createDisabledReason}
          onClick={onCreate}
        >
          <PlusIcon />
          {text.create}
        </Button>
        {onCollapse === undefined ? null : (
          <Button
            size="icon-sm"
            variant="ghost"
            type="button"
            aria-label={text.collapse}
            title={touch ? text.collapse : text.collapseTitle}
            data-testid="session-list-collapse"
            onClick={onCollapse}
          >
            <PanelLeftCloseIcon />
          </Button>
        )}
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pt-3 pb-2">
        <label className="relative flex items-center">
          <span className="sr-only">{text.searchLabel}</span>
          <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground" aria-hidden="true" />
          <Input
            className="h-8 pr-7 pl-8"
            placeholder={text.searchPlaceholder}
            value={keyword}
            data-testid="session-search"
            onChange={(event) => onKeywordChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && keyword !== "") {
                event.preventDefault();
                onKeywordChange("");
              }
            }}
          />
          {keyword === "" ? null : (
            <button
              type="button"
              aria-label={text.clearSearch}
              className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-xs text-subtle-foreground hover:bg-muted hover:text-foreground"
              onClick={() => onKeywordChange("")}
            >
              <XIcon className="size-3" />
            </button>
          )}
        </label>
        <SegmentedControl
          size="sm"
          aria-label={text.filtersLabel}
          value={filter}
          onValueChange={onFilterChange}
          className="w-full max-w-full gap-px overflow-x-auto [scrollbar-width:none]! [&::-webkit-scrollbar]:hidden! [&>*]:shrink-0 [&>*]:grow [&>*]:px-1 [&>*]:text-[11px]"
          options={[
            {
              value: "all",
              label: (
                <span title={text.filters.allHint} data-session-filter="all">
                  {text.filters.all}
                </span>
              ),
            },
            { value: "running", label: runningCount > 0 ? text.filters.runningCount(runningCount) : text.filters.running },
            { value: "needs-me", label: needsMeCount > 0 ? text.filters.needsMeCount(needsMeCount) : text.filters.needsMe },
            {
              value: "ended",
              label: (
                <span className="inline-flex items-center gap-1" data-session-filter="ended">
                  {text.filters.ended}
                  {endedAttention === null ? null : (
                    <span className="inline-flex" title={text.ended.attention[endedAttention]} data-testid="session-ended-attention" data-status={endedAttention}>
                      <SessionStatusDot status={endedAttention} />
                      <span className="sr-only">{text.ended.attention[endedAttention]}</span>
                    </span>
                  )}
                </span>
              ),
            },
            { value: "room-tasks", label: text.filters.roomTasks },
          ]}
        />
        {leftProjectCount > 0 || leftProjects ? (
          <button
            type="button"
            aria-pressed={leftProjects}
            className={cn(
              "flex h-7 items-center gap-1.5 self-start rounded-sm px-2 text-caption outline-none focus-visible:ring-2 focus-visible:ring-ring",
              leftProjects ? "bg-muted-strong font-medium text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            onClick={() => onFilterChange(leftProjects ? "all" : "left-projects")}
            data-testid="session-list-left-projects"
          >
            {leftProjects ? t.projectMembers.sessions.back : t.projectMembers.sessions.entry(leftProjectCount)}
          </button>
        ) : null}
        {onSourceChange === undefined || flatList ? null : (
          <SegmentedControl<SessionSource>
            size="sm"
            aria-label={text.sourceLabel}
            value={source}
            onValueChange={onSourceChange}
            options={[
              { value: "all", label: text.sources.all },
              { value: "general", label: text.sources.general },
              ...(larkAvailable ? [{ value: "lark" as const, label: t.larkBoard.source.lark }] : []),
              { value: "suduo", label: t.larkBoard.source.suduo },
            ]}
            data-testid="session-list-source"
          />
        )}
      </div>
        </>
      )}
      <div className={cn("min-h-0 flex-1 overflow-y-auto", phone ? "px-3 pt-2 pb-[calc(var(--safe-bottom)+16px)]" : "px-2 pb-3")}>
        {loading ? (
          <div className="flex flex-col gap-3 p-2" aria-busy="true" aria-label={text.loading}>
            {[0, 1, 2, 3].map((index) => (
              <div key={index} className="flex flex-col gap-1.5">
                <Skeleton className="h-3.5 w-3/4" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
        ) : null}
        {error}
        {!loading && error === null && items.length === 0 ? (
          roomTasks ? (
            <EmptyList title={text.empty.roomTasks.title} description={text.empty.roomTasks.description} />
          ) : leftProjects ? (
            <EmptyList title={t.projectMembers.sessions.emptyTitle} description={t.projectMembers.sessions.emptyDescription} />
          ) : (
            <EmptyList title={text.empty.sessions.title} description={text.empty.sessions.description} />
          )
        ) : null}
        {!loading && items.length > 0 && (flatList ? roomVisible.length === 0 : modelEmpty) ? (
          keyword.trim() !== "" ? (
            <EmptyList title={text.empty.noMatch(keyword.trim())} description={endedHere > 0 ? "" : text.empty.noMatchHint} />
          ) : filter === "running" || filter === "needs-me" ? (
            <EmptyList title={filter === "running" ? text.empty.noRunning : text.empty.noNeedsMe} description={text.empty.filterHint} />
          ) : endedView ? (
            <EmptyList title={text.empty.ended.title} description={text.empty.ended.description} />
          ) : endedHere > 0 ? (
            // 这里的都结束了：说明去哪看（4.4）。
            <EmptyList title={text.empty.allEnded.title} description={text.empty.allEnded.description} />
          ) : sourceEmpty !== null ? (
            <EmptyList title={sourceEmpty.title} description={sourceEmpty.description} />
          ) : null
        ) : null}
        {flatList ? renderDays(roomVisible) : null}
        {model === null ? null : (
          <DndContext
            sensors={sensors}
            collisionDetection={sameContainerCollision}
            accessibility={{ announcements, screenReaderInstructions: { draggable: text.order.dragInstructions } }}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onDragCancel={() => setDragging(null)}
          >
            {!hasPinnedArea ? null : (
              <section className="mt-2 flex flex-col gap-0.5" aria-label={text.pinned} data-testid="session-pinned">
                <h3 className="m-0 flex items-center gap-1 px-2 pb-1 text-caption font-medium text-subtle-foreground">
                  <PinIcon className="size-3" aria-hidden="true" />
                  {text.pinned}
                </h3>
                <SortableContext
                  id={PINNED_CONTAINER}
                  items={model.pinned.map((entry) => sortableId(PINNED_CONTAINER, entry.key))}
                  strategy={verticalListSortingStrategy}
                >
                  {model.pinned.map((entry) =>
                    entry.type === "session" ? (
                      <SortableItem
                        key={entry.key}
                        id={sortableId(PINNED_CONTAINER, entry.key)}
                        disabled={!canReorder || phone || renaming === entry.item.id}
                      >
                        {(handle) => (
                          <ul
                            ref={handle.nodeRef}
                            style={handle.style}
                            className={cn(
                              "m-0 flex list-none flex-col p-0",
                              phone && "overflow-hidden rounded-xl border border-border bg-card",
                            )}
                          >
                            {renderRow(entry.item, false, { container: PINNED_CONTAINER, drag: handle })}
                          </ul>
                        )}
                      </SortableItem>
                    ) : (
                      renderGroup(entry.group, PINNED_CONTAINER)
                    ),
                  )}
                </SortableContext>
              </section>
            )}
            {hasPinnedArea && hasRestArea ? <div className="mx-2 my-2 border-t border-border" role="separator" /> : null}
            {endedView ? (
              // 「已结束」（会话列表已结束分栏 4.1）：同样分组、按结束时间，不能拖；「普通会话」切换项平铺。
              source === "general" ? (
                <ul className="m-0 mt-2 flex list-none flex-col gap-0.5 p-0">{nestByParent(generalFlat).map(({ item, nested }) => renderRow(item, nested))}</ul>
              ) : (
                model.groups.map((group) => renderGroup(group, null))
              )
            ) : source === "general" ? (
              // 「普通会话」切换项（R6）：没拖过按今天 / 昨天 / 更早分段，拖过之后按人排的顺序平铺。
              <SortableContext
                id={generalContainer}
                items={
                  generalByDay
                    ? groupByDay(generalFlat, t).flatMap((day) => blockIds(nestByParent(day.items), generalContainer))
                    : blockIds(nestByParent(generalFlat), generalContainer)
                }
                strategy={verticalListSortingStrategy}
              >
                {generalByDay ? (
                  renderDays(generalFlat, generalContainer)
                ) : (
                  <ul className="m-0 mt-2 flex list-none flex-col gap-0.5 p-0">{renderBlocks(nestByParent(generalFlat), generalContainer)}</ul>
                )}
              </SortableContext>
            ) : (
              <>
                <SortableContext
                  id={GROUPS_CONTAINER}
                  items={model.groups.map((group) => sortableId(GROUPS_CONTAINER, group.key))}
                  strategy={verticalListSortingStrategy}
                >
                  {model.groups.map((group) => renderGroup(group, GROUPS_CONTAINER))}
                </SortableContext>
              </>
            )}
            <DragOverlay dropAnimation={null}>
              <div aria-hidden="true">{renderDragPreview()}</div>
            </DragOverlay>
          </DndContext>
        )}
        {!loading && keyword.trim() !== "" && endedHere > 0 ? (
          <button
            type="button"
            className="mt-2 flex w-full items-center justify-center gap-1 rounded-md px-2 py-1.5 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onFilterChange("ended")}
            data-testid="session-ended-matches"
          >
            {text.ended.moreMatches(endedHere)}
            <span className="font-medium text-foreground">{text.ended.view}</span>
          </button>
        ) : null}
        {hasMore ? (
          <Button size="sm" variant="ghost" className="mt-2 w-full" loading={loadingMore} onClick={onLoadMore}>
            {text.loadMore}
          </Button>
        ) : null}
        {phone && !loading && items.length > 0 && !(flatList ? roomVisible.length === 0 : modelEmpty) ? (
          <p className="m-0 px-1 pt-4 pb-2 text-caption text-subtle-foreground" data-testid="mobile-session-swipe-hint">
            {t.conversation.mobile.list.swipeHint}
          </p>
        ) : null}
      </div>
      {onEndMany === undefined ? null : (
        <EndStaleDialog
          open={endStaleOpen}
          onOpenChange={setEndStaleOpen}
          items={visible}
          marks={marks}
          pins={pins}
          statusOf={statusOf}
          onConfirm={(targets) => {
            // 标完它们挪去「已结束」，「普通会话」组可能整组没了：焦点放到「已结束」分栏名上（同单条，4.2）。
            focusAfterChange.current = { selector: filterTab("ended"), at: Date.now() };
            setEndStaleOpen(false);
            onEndMany(targets);
          }}
        />
      )}
    </nav>
  );
}

const noop = () => undefined;

/** 组头显示的编号、标题与读屏名。 */
function groupLabel(group: SourceGroup, text: Messages["conversation"]["list"]): { number: string | null; title: string | null; name: string } {
  const number = sourceGroupNumber(group);
  const title = group.kind === "general" ? text.group.general : (group.title ?? (number === null ? text.group.untitled : null));
  const name = [number, title].filter((part): part is string => part !== null).join(" ");
  return { number, title, name };
}

/**
 * 组头左边：折叠箭头、折叠时的汇总状态、编号、标题、标记小标签（组头与拖动时跟着鼠标的组头共用）。
 * titleHoverProps：停在标题上弹出卡片（会话列表标记与备注卡片 R7）；showEnded：「运行中」「需要我」里已结束的也带小标签（会话列表已结束分栏 4.1）。
 */
function GroupHeaderLabel({
  collapsed,
  attention,
  number,
  title,
  showEnded = false,
  mark,
  titleHoverProps,
}: {
  collapsed: boolean;
  attention: Extract<SessionUiStatus, "approval" | "error" | "running"> | null;
  number: string | null;
  title: string | null;
  showEnded?: boolean;
  mark?: SessionMarkDto;
  titleHoverProps?: MarkCardHandle["hoverProps"];
}) {
  const text = useT().conversation.list;
  return (
    <>
      <ChevronRightIcon
        className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--dur-fast)", !collapsed && "rotate-90")}
        aria-hidden="true"
      />
      {attention === null ? null : (
        <span className="inline-flex shrink-0" title={text.group.attention[attention]} data-testid="session-group-attention" data-status={attention}>
          <SessionStatusDot status={attention} />
        </span>
      )}
      {number === null ? null : (
        <span
          className="shrink-0 rounded-xs bg-muted px-1 font-mono text-caption text-muted-foreground group-hover/header:bg-background"
          data-testid="session-group-number"
          {...titleHoverProps}
        >
          {number}
        </span>
      )}
      {title === null ? null : (
        <span className="min-w-0 flex-1 truncate text-caption font-semibold text-foreground" title={title}>
          <span {...titleHoverProps}>{title}</span>
        </span>
      )}
      <MarkBadges mark={mark} showDone={showEnded} />
    </>
  );
}

/** 不能拖的一项（「已结束」里的组）：DOM 结构与 SortableItem 一样，只是没有拖动。 */
function StaticItem({ children }: { children(handle: DragHandle): ReactNode }) {
  return children(STATIC_HANDLE);
}

const STATIC_HANDLE: DragHandle = { nodeRef: noop, style: undefined, activatorRef: noop, activatorProps: {} };

/** 一处里的块：顶层行 + 缩进在它下面的子会话（nestByParent 把子会话排在父会话后面）。 */
function toBlocks(entries: ReadonlyArray<{ item: SessionListItemDto; nested: boolean }>) {
  const blocks: Array<{ head: SessionListItemDto; rows: Array<{ item: SessionListItemDto; nested: boolean }> }> = [];
  for (const entry of entries) {
    const last = blocks.at(-1);
    if (entry.nested && last !== undefined) last.rows.push(entry);
    else blocks.push({ head: entry.item, rows: [entry] });
  }
  return blocks;
}

/** 行在哪一处：一处里的行都带上，能不能拖、有没有「移动」由这一处与行本身决定。 */
interface RowPlace {
  container: string;
  drag: DragHandle;
  /** 「移动」之后：挪到 5 条之后时展开这一组。 */
  onMoved?(next: readonly string[]): void;
}

/** 拖动用的把手：整块（行连同子会话 / 整个组）跟着挪，按住行的打开按钮或组头的折叠按钮拖。 */
interface DragHandle {
  nodeRef(node: HTMLElement | null): void;
  style: CSSProperties | undefined;
  activatorRef(node: HTMLElement | null): void;
  /** 指针按下的监听与读屏说明；不能拖时为空。 */
  activatorProps: Record<string, unknown>;
}

/** 可拖的一项（disabled 时照样占位，只是拖不动、不当落点）；渲染交给 children，DOM 结构不因能不能拖而变。 */
function SortableItem({ id, disabled, children }: { id: string; disabled: boolean; children(handle: DragHandle): ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const style: CSSProperties | undefined =
    transform === null && !isDragging
      ? undefined
      : {
          ...(transform === null ? {} : { transform: `translate3d(0, ${String(transform.y)}px, 0)` }),
          ...(transition === undefined ? {} : { transition }),
          // 原位置淡出，留一个占位（会话列表拖动排序 4.1）。
          ...(isDragging ? { opacity: 0.4 } : {}),
        };
  return children({
    nodeRef: setNodeRef,
    style,
    activatorRef: setActivatorNodeRef,
    // 只要指针监听与读屏说明：把手本来就是按钮，不要 dnd-kit 的 role / tabIndex / 「sortable」角色描述。
    activatorProps: disabled ? {} : { ...listeners, "aria-describedby": attributes["aria-describedby"] },
  });
}

/** 「移动」子菜单（R7）：移到最上 / 上移 / 下移，到头置灰。 */
interface MoveAction {
  canUp: boolean;
  canDown: boolean;
  toTop(): void;
  up(): void;
  down(): void;
}

function MoveSubmenu({ move }: { move: MoveAction }) {
  const text = useT().conversation.list.order;
  return (
    <AdaptiveMenuSub>
      <AdaptiveMenuSubTrigger data-testid="session-move">
        <MoveVerticalIcon />
        {text.move}
      </AdaptiveMenuSubTrigger>
      <AdaptiveMenuSubContent className="w-36">
        <AdaptiveMenuItem disabled={!move.canUp} onSelect={move.toTop} data-testid="session-move-top">
          <ArrowUpToLineIcon />
          {text.moveToTop}
        </AdaptiveMenuItem>
        <AdaptiveMenuItem disabled={!move.canUp} onSelect={move.up} data-testid="session-move-up">
          <ArrowUpIcon />
          {text.moveUp}
        </AdaptiveMenuItem>
        <AdaptiveMenuItem disabled={!move.canDown} onSelect={move.down} data-testid="session-move-down">
          <ArrowDownIcon />
          {text.moveDown}
        </AdaptiveMenuItem>
      </AdaptiveMenuSubContent>
    </AdaptiveMenuSub>
  );
}

/** 会话在分组列表里的位置（组的键 + 组内按显示顺序的序号）；在置顶区单独显示或没找到为 null。 */
function locateSession(model: SourceListModel, sessionId: string): { key: string; index: number } | null {
  for (const group of allGroupsOf(model)) {
    const index = nestByParent(group.items).findIndex((entry) => entry.item.id === sessionId);
    if (index >= 0) return { key: group.key, index };
  }
  return null;
}

/**
 * 组的折叠（R6）：按项目记在浏览器里；换项目时换成那个项目记的。
 * kind = endedCollapsed 时记的是「已结束」里折叠了的组（和「全部」分开记，会话列表已结束分栏 4.1）。
 */
function useCollapsedGroups(scope: string, kind: RememberedFoldKind = "collapsed"): [ReadonlySet<string>, (key: string, collapse: boolean) => void] {
  const [state, setState] = useState(() => ({ scope, keys: new Set(scope === "" ? [] : readCollapsedGroups(scope, kind)) as ReadonlySet<string> }));
  if (state.scope !== scope) {
    // 换了项目：按那个项目记的重来（渲染期间调整状态，React 会立即重渲）。
    setState({ scope, keys: new Set(scope === "" ? [] : readCollapsedGroups(scope, kind)) });
  }
  const keys = state.scope === scope ? state.keys : new Set<string>();
  const changed = useRef(false);
  useEffect(() => {
    // 只在人点过之后写（换项目时读进来的不用写回去）。
    if (!changed.current || state.scope === "") return;
    writeCollapsedGroups(state.scope, [...state.keys], kind);
  }, [state]);
  const setCollapsed = (key: string, collapse: boolean) => {
    changed.current = true;
    setState((current) => {
      const next = new Set(current.keys);
      // 先删再加：最近折叠的排在最后，超出上限时丢掉最早的。
      next.delete(key);
      if (collapse) next.add(key);
      return { scope: current.scope, keys: next };
    });
  };
  return [keys, setCollapsed];
}

interface RowPinAction {
  pinned: boolean;
  label: string;
  onSelect(): void;
}

/** 会话的卡片（会话列表标记与备注卡片 4.5）。 */
interface RowCard {
  /** 带标记或备注、没在拖动或改名时停在名字上自动弹出（R7）。 */
  hoverEnabled: boolean;
  /** 属于哪条需求（卡片里「属于 …」）；普通会话为 null。 */
  groupName: string | null;
  /** 会话自己标了已结束（「…」里显示「取消已结束」）。 */
  ended: boolean;
  /** 所在需求组整组标了已结束：「…」里不给标 / 取消（组还结束着，取消会话自己的也挪不回去；到组头或卡片里改，会话列表已结束分栏 4.2）。 */
  groupEnded: boolean;
  onUpdate: MarkUpdater;
}

/** 成员徽标（主理会话成员栏 R2）：16px 圆角方块叠放头像 + 摘要文字（「执行中 N · 待验收 N」，两项为 0 只显示头像）。 */
function MemberDelegationBadge({
  item,
  summary,
  agentNames,
}: {
  item: SessionListItemDto;
  summary: SessionDelegationSummaryDto;
  agentNames: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const ids = memberAgentIds(item);
  const shown = ids.slice(0, MAX_MEMBER_AVATARS);
  const overflow = ids.length - shown.length;
  const resolvedNames = ids.map((id) => resolveAgentName(id, agentNames, id === item.agentId ? item.agent?.displayName : undefined));
  const summaryText = formatDelegationSummary(summary, t);
  const badgeTone = summary.running > 0 ? "bg-primary-soft text-primary-text" : "bg-warning-soft text-warning";

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" data-testid="session-row-members">
      {shown.length === 0 ? null : (
        <span
          className="inline-flex shrink-0 items-center"
          title={t.sessions.delegation.membersTitle(resolvedNames.join(t.sessions.delegation.separator))}
          data-testid="session-row-member-avatars"
        >
          {shown.map((id, index) => {
            const name = resolveAgentName(id, agentNames, id === item.agentId ? item.agent?.displayName : undefined);
            return (
              <span
                key={id}
                className={cn(
                  "inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-[10px] leading-none font-semibold ring-1 ring-card select-none",
                  index > 0 && "-ml-1",
                  agentAvatarTone(id),
                )}
                data-testid="session-row-member-avatar"
                data-agent-id={id}
              >
                {agentInitial(name)}
              </span>
            );
          })}
          {overflow > 0 ? (
            <span
              className="-ml-1 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-xs bg-muted px-0.5 text-[10px] leading-none font-medium text-muted-foreground ring-1 ring-card select-none"
              data-testid="session-row-member-overflow"
            >
              {t.sessions.delegation.moreAgents(overflow)}
            </span>
          ) : null}
        </span>
      )}
      {summaryText === "" ? null : (
        <span
          className={cn("inline-flex min-w-0 items-center gap-1 rounded-xs px-1.5 py-0.5 text-caption leading-4 font-medium", badgeTone)}
          data-testid="session-row-delegation-summary"
        >
          {summary.running > 0 ? <span className="size-1.5 shrink-0 animate-breathe-soft rounded-full bg-primary" aria-hidden="true" /> : null}
          <span className="truncate">{summaryText}</span>
        </span>
      )}
    </span>
  );
}

function SessionRow({
  item,
  nested,
  parentLabel,
  status,
  pending,
  active,
  projectName,
  leftProject = false,
  agentNames,
  renaming,
  onOpen,
  onStartRename,
  onRename,
  onCancelRename,
  onArchive,
  onDelete,
  onOpenRoom,
  searchHit,
  onOpenHit,
  pin,
  move,
  drag,
  preview = false,
  mark,
  card,
  showEnded = false,
  phone = false,
  mobileSubtitle = "",
  swipeOpen = false,
  onSwipeOpenChange,
}: {
  item: SessionListItemDto;
  /** 接着做 / 委派出来、排在父会话后面的会话：缩进一级（多 Agent 协作 S7）。 */
  nested: boolean;
  /** 「接续自 / 委派自 / 评审」那一句（父会话在列表里才有，parentLabelOf）。 */
  parentLabel: string | null;
  status: ReturnType<typeof rowStatus>;
  /** 等你确认的数量。 */
  pending: number;
  active: boolean;
  projectName: string;
  /** 所属项目已不在我的项目列表里。 */
  leftProject?: boolean;
  /** 本机 Agent 的显示名查表（来自 localAgentsQuery）。 */
  agentNames: ReadonlyMap<string, string>;
  renaming: boolean;
  onOpen(): void;
  onStartRename(): void;
  onRename(title: string): void;
  onCancelRename(): void;
  onArchive(): void;
  onDelete(): void;
  onOpenRoom?(): void;
  /** 搜索命中被收起的子会话（主理会话成员栏 R3）：行下面显示淡色提示，点它打开子会话。 */
  searchHit?: SessionListItemDto;
  onOpenHit?(): void;
  /** 普通会话置顶自己、需求会话置顶整条需求（R8）；房间任务没有。 */
  pin?: RowPinAction;
  /** 「移动」子菜单（能拖的顶层行才有）。 */
  move?: MoveAction;
  /** 按住打开按钮拖动这一块（能拖的顶层行才有）。 */
  drag?: DragHandle;
  /** 拖动时跟着鼠标的那一份：只有行本身，没有菜单。 */
  preview?: boolean;
  /** 标记与备注（会话列表标记与备注卡片）：标题后的小标签。 */
  mark?: SessionMarkDto;
  /** 卡片；没有时（房间任务、没接标记）不弹卡片、菜单里没有入口。 */
  card?: RowCard;
  /** 「运行中」「需要我」里：已结束的也带小标签（会话列表已结束分栏 4.1）。 */
  showEnded?: boolean;
  /** 手机档列表行（左滑快捷操作 + 长按与行尾「…」同菜单）。 */
  phone?: boolean;
  mobileSubtitle?: string;
  swipeOpen?: boolean;
  onSwipeOpenChange?(open: boolean): void;
}) {
  const t = useT();
  const text = t.conversation.list.row;
  const [draft, setDraft] = useState(item.title);
  const [menuOpen, setMenuOpen] = useState(false);
  const roomTask = item.roomTask ?? null;
  const agentName = item.agent?.displayName ?? item.agentId ?? "";
  const previewText = item.preview === null ? null : `${item.preview.role === "user" ? text.previewFromYou : ""}${item.preview.text}`;
  const title = item.title || t.conversation.untitled;
  // 一轮结束后还没看过（进行中看板与会话完成提醒 B5）：标题加粗、加一个点；正开着的不算。委派 / 评审子会话不带 readState。
  const unread = !active && !preview && item.readState?.unread === true;
  const toggleUnread = async () => {
    try {
      await api.setSessionUnread(item.id, !unread);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.desk.card.unreadFailed });
    }
  };
  const delegationSummary = item.delegationSummary;
  const hasDelegationText = delegationSummary !== undefined && (delegationSummary.running > 0 || delegationSummary.awaiting > 0);
  const searchHitLabel =
    searchHit === undefined
      ? null
      : t.sessions.delegation.searchHit(
          resolveAgentName(searchHit.agentId, agentNames, searchHit.agent?.displayName),
          searchHit.title || t.conversation.untitled,
        );
  const menuSubtitle = [agentName, mobileSubtitle].filter(Boolean).join(" · ");
  const renderMenuContent = (handle: MarkCardHandle | null) => (
    <AdaptiveMenuContent
      align="end"
      className="w-44"
      title={title}
      {...(menuSubtitle === "" ? {} : { subtitle: menuSubtitle })}
      {...handle?.menuContentProps}
    >
      {pin === undefined ? null : (
        <AdaptiveMenuItem onSelect={pin.onSelect}>
          {pin.pinned ? <PinOffIcon /> : <PinIcon />}
          {pin.label}
        </AdaptiveMenuItem>
      )}
      {card === undefined || card.groupEnded ? null : (
        <AdaptiveMenuItem onSelect={() => void card.onUpdate({ mark: card.ended ? null : "done" })} data-testid="session-end">
          {card.ended ? <Undo2Icon /> : <SquareCheckIcon />}
          {card.ended ? t.conversation.list.ended.unend : t.conversation.list.ended.end}
        </AdaptiveMenuItem>
      )}
      {handle === null ? null : (
        <AdaptiveMenuItem onSelect={handle.openFromMenu} data-testid="session-open-card">
          <StickyNoteIcon />
          {text.openCard}
        </AdaptiveMenuItem>
      )}
      {item.readState === undefined ? null : (
        <AdaptiveMenuItem onSelect={() => void toggleUnread()} data-testid="session-toggle-read">
          {unread ? <MailOpenIcon /> : <MailIcon />}
          {unread ? t.desk.list.markRead : t.desk.list.markUnread}
        </AdaptiveMenuItem>
      )}
      {move === undefined ? null : <MoveSubmenu move={move} />}
      <AdaptiveMenuItem
        onSelect={() => {
          setDraft(item.title);
          onStartRename();
        }}
      >
        <PencilIcon />
        {text.rename}
      </AdaptiveMenuItem>
      {onOpenRoom === undefined ? null : (
        <AdaptiveMenuItem onSelect={onOpenRoom}>
          <MessageCircleIcon />
          {text.openInRoom}
        </AdaptiveMenuItem>
      )}
      <AdaptiveMenuItem onSelect={onArchive}>
        <ArchiveIcon />
        {text.archive}
      </AdaptiveMenuItem>
      <AdaptiveMenuSeparator />
      <AdaptiveMenuItem variant="danger" onSelect={onDelete}>
        <Trash2Icon />
        {text.delete}
      </AdaptiveMenuItem>
    </AdaptiveMenuContent>
  );
  const renderRenameInput = () => (
    <>
      <SessionStatusDot status={status} />
      <label htmlFor={`rename-${item.id}`} className="sr-only">{text.renameLabel}</label>
      <input
        id={`rename-${item.id}`}
        className="h-7 min-w-0 flex-1 rounded-sm border border-primary bg-card px-1.5 text-small text-foreground outline-none max-md:h-10 max-md:text-[16px] touch:text-[16px]"
        value={draft}
        maxLength={120}
        autoFocus
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => (draft.trim() === "" ? onCancelRename() : onRename(draft.trim()))}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            if (draft.trim() === "") onCancelRename();
            else onRename(draft.trim());
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancelRename();
          }
        }}
      />
    </>
  );
  const renderItem = (handle: MarkCardHandle | null) => {
    if (phone && !preview) {
      return (
        <MobileSessionSwipeRow
          item={item}
          status={status}
          pending={pending}
          active={active}
          subtitle={mobileSubtitle}
          agentName={agentName}
          agentToneClass={agentAvatarTone(item.agentId)}
          agentInitialChar={agentInitial(agentName)}
          isPinned={pin?.pinned === true}
          {...(mark === undefined ? {} : { mark })}
          showEnded={showEnded}
          swipeOpen={swipeOpen}
          onSwipeOpenChange={(open) => onSwipeOpenChange?.(open)}
          onOpen={onOpen}
          onOpenMenu={() => setMenuOpen(true)}
          {...(pin === undefined ? {} : { onPin: pin.onSelect, pinLabel: pin.pinned ? text.unpin : text.pin })}
          onArchive={onArchive}
          renaming={renaming}
          renameInput={renderRenameInput()}
          nested={nested}
          details={
            delegationSummary !== undefined || leftProject || (parentLabel !== null && !nested) || (!hasDelegationText && previewText) ? (
              <>
                {delegationSummary !== undefined ? <MemberDelegationBadge item={item} summary={delegationSummary} agentNames={agentNames} /> : null}
                {leftProject ? (
                  <span className="shrink-0 rounded-xs bg-muted px-1 text-muted-foreground" data-testid="session-row-left-project">
                    {t.projectMembers.leftProject}
                  </span>
                ) : null}
                {parentLabel === null || nested ? null : (
                  <span className="shrink-0 truncate text-muted-foreground" data-testid="session-row-continued-from">
                    {parentLabel}
                  </span>
                )}
                {hasDelegationText || !previewText ? null : <span className="min-w-0 flex-1 truncate">{previewText}</span>}
              </>
            ) : undefined
          }
          searchHit={
            searchHit === undefined || searchHitLabel === null ? undefined : (
              <button
                type="button"
                className="mx-3 mb-2 ml-8.5 flex min-h-11 w-[calc(100%-2.875rem)] min-w-0 items-center rounded-sm border-l-2 border-primary bg-muted/60 px-3 text-left text-small text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                onClick={onOpenHit}
                data-testid="session-row-search-hit"
                data-hit-session-id={searchHit.id}
              >
                <span className="truncate">{searchHitLabel}</span>
              </button>
            )
          }
          menu={
            <AdaptiveMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <AdaptiveMenuTrigger asChild>
                <MobileRowMoreButton
                  label={text.moreActions(item.title)}
                  {...(handle === null ? {} : { buttonRef: handle.triggerRef })}
                />
              </AdaptiveMenuTrigger>
              {renderMenuContent(handle)}
            </AdaptiveMenu>
          }
        />
      );
    }
    return (
    <li
      className={cn(
        "group/row relative flex flex-col rounded-md",
        active ? "bg-muted-strong" : "hover:bg-muted",
        nested && "ml-4",
      )}
      data-testid="session-row"
      data-session-id={preview ? undefined : item.id}
      data-active={active ? "true" : "false"}
      {...handle?.anchorProps}
    >
      {renaming ? (
        <div className="flex w-full items-center gap-2 px-2 py-2">
          {renderRenameInput()}
        </div>
      ) : (
        <>
          <button
            ref={drag?.activatorRef}
            type="button"
            className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-current={active ? "page" : undefined}
            onClick={onOpen}
            {...(preview ? { tabIndex: -1 } : {})}
            {...drag?.activatorProps}
          >
            <span className="flex w-full items-center gap-2">
              <SessionStatusDot status={status} />
              <span
                className={cn("min-w-0 flex-1 truncate text-small text-foreground", active || unread ? "font-semibold" : "font-medium")}
              >
                <span {...handle?.hoverProps} data-testid="session-row-title">
                  {title}
                </span>
              </span>
              {unread ? <span className="size-2 shrink-0 rounded-full bg-primary" data-testid="session-row-unread" aria-label={t.desk.list.unread} role="img" /> : null}
              {preview ? null : <MarkBadges mark={mark} showDone={showEnded} />}
              <time
                className={cn("shrink-0 text-caption text-subtle-foreground group-hover/row:invisible", !preview && "touch:invisible")}
                dateTime={new Date(lastActivity(item)).toISOString()}
              >
                {formatRelativeTime(lastActivity(item))}
              </time>
            </span>
            <span className="flex w-full items-center gap-1.5 pl-5.5 text-caption text-subtle-foreground">
              {roomTask === null ? null : (
                <span className="inline-flex max-w-[50%] shrink-0 items-center gap-0.5 truncate rounded-xs bg-muted px-1 text-muted-foreground" data-testid="session-room-task">
                  <HashIcon className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{roomTask.roomName}</span>
                </span>
              )}
              {delegationSummary !== undefined ? (
                <MemberDelegationBadge item={item} summary={delegationSummary} agentNames={agentNames} />
              ) : agentName === "" ? null : (
                /* 来源交给组头（会话列表按来源分组与置顶 4.4）；Agent 名一律显示（R11）。 */
                <span className="shrink-0 rounded-xs bg-muted px-1 text-muted-foreground" title={t.agents.badge(agentName)} data-testid="session-row-agent">
                  {agentName}
                </span>
              )}
              {leftProject ? (
                <span className="shrink-0 rounded-xs bg-muted px-1 text-muted-foreground" data-testid="session-row-left-project">
                  {t.projectMembers.leftProject}
                </span>
              ) : null}
              {status === "approval" ? (
                <span className="shrink-0 font-medium text-warning" data-testid="session-row-approval">
                  {text.awaitingApproval(pending)}
                </span>
              ) : null}
              {parentLabel === null || nested ? null : (
                <span className="shrink-0 truncate text-muted-foreground" data-testid="session-row-continued-from">
                  {parentLabel}
                </span>
              )}
              {hasDelegationText ? null : <span className="min-w-0 truncate">{previewText ?? projectName}</span>}
            </span>
          </button>
          {searchHit === undefined || searchHitLabel === null || preview ? null : (
            <button
              type="button"
              className="mx-2 mb-1.5 ml-7.5 flex min-w-0 items-center rounded-xs border-l-2 border-primary bg-card/80 px-2 py-0.5 text-left text-caption text-subtle-foreground outline-none hover:bg-card hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              title={searchHitLabel}
              onClick={onOpenHit}
              data-testid="session-row-search-hit"
              data-hit-session-id={searchHit.id}
            >
              <span className="truncate">{searchHitLabel}</span>
            </button>
          )}
          {preview ? null : (
            <AdaptiveMenu modal={false}>
              <AdaptiveMenuTrigger asChild>
                <button
                  ref={handle?.triggerRef}
                  type="button"
                  className="absolute top-1.5 right-1.5 inline-flex size-6 items-center justify-center rounded-sm text-subtle-foreground opacity-0 outline-none group-hover/row:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:opacity-100 touch:opacity-100"
                  aria-label={text.moreActions(item.title)}
                >
                  <MoreHorizontalIcon className="size-4" />
                </button>
              </AdaptiveMenuTrigger>
              {renderMenuContent(handle)}
            </AdaptiveMenu>
          )}
        </>
      )}
    </li>
    );
  };
  if (card === undefined || preview) return renderItem(null);
  return (
    <MarkCard
      hoverEnabled={card.hoverEnabled}
      label={t.conversation.list.card.label(title)}
      content={(control) => (
        <SessionCardContent
          item={item}
          mark={mark}
          status={status}
          pending={pending}
          lastActivityAt={lastActivity(item)}
          parentLabel={parentLabel}
          groupName={card.groupName}
          onUpdate={card.onUpdate}
          control={control}
        />
      )}
    >
      {renderItem}
    </MarkCard>
  );
}

function EmptyList({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="sessions-empty">
      <MessagesSquareIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
      <p className="m-0 text-small font-medium text-foreground">{title}</p>
      {description === "" ? null : <p className="m-0 text-caption text-subtle-foreground">{description}</p>}
    </div>
  );
}
