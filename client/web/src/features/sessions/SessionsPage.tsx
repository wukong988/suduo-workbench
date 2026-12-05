import type { ListSessionPinsResponse, SessionDto, SessionListItemDto, SessionMarkDto, SessionPinDto, SessionPinKind } from "@suduo/client-contracts";
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { InfoIcon, MessagesSquareIcon, PanelLeftOpenIcon, PlusIcon, RotateCcwIcon, SlidersHorizontalIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Group as PanelGroup, Panel, Separator as PanelSeparator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { api } from "../../api/client.js";
import { rememberProjectId, useCurrentProject, useRemoteProjectName } from "../../app/project-context.js";
import { registerSessionListToggle } from "../../app/shell/shell-actions.js";
import { usePageChrome, type PageChrome } from "../../app/shell/mobile/page-chrome.js";
import { useTouchDevice } from "../../app/touch.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { MobileSessionFilterSheet } from "./MobileSessionSwipeRow.js";
import { useLeftProjectCheck } from "../project-members/queries.js";
import { SessionRuntime } from "../../app/SessionRuntime.js";
import { useSessionLauncher } from "../../app/shell/SessionLauncher.js";
import type { LinkedRequirement } from "../../components/RequirementMaterials.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, RegionError } from "../../feedback/components/index.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { reportFailure } from "../../feedback/report.js";
import { useCarried, useCarrySource, useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import type { SessionLiveRunState } from "../../ui/session-status.js";
import { SessionList, type GroupFallback } from "./SessionList.js";
import { useBoardSource } from "../lark/board/queries.js";
import { useCloudFeature } from "../requirements/cloud-features.js";
import { requirementQuery } from "../requirements/queries.js";
import { localAgentsQuery } from "../agents/queries.js";
import {
  allSessionsQuery,
  flattenSessions,
  patchSessionListData,
  pinTargetOf,
  requirementsMissingSnapshot,
  sessionKeys,
  sessionListQuery,
  sessionFilterParam,
  sessionMarkKeys,
  sessionPinKeys,
  sessionPinsQuery,
  sessionSourceParam,
  sourceGroupNumber,
  type SessionFilter,
  type SessionListData,
  type SessionSource,
  type SourceGroup,
} from "./session-list.js";
import { useSessionMarks } from "./session-marks.js";
import { groupContainer, PINNED_CONTAINER, useSessionListOrder } from "./session-order.js";

/** 老会话缺需求编号或标题时最多替几条需求查详情（需求 4.9）。 */
const FALLBACK_LOOKUP_MAX = 20;


/**
 * 会话页（需求 §4.5）：会话列表（默认 280px）｜会话（对话 + 检查面板），列表可拖宽、⌘B 收起。
 * 列表只列当前项目的会话（用户 2026-10-01 改口径）；打开别的项目的会话（从我的工作、需求页等处跳来）时，
 * 当前项目跟到会话所属项目。列表栏常驻，右侧会话按 key=sessionId 重挂，切会话时列表的搜索与筛选不丢。
 */
export function SessionsPage({ session }: { session: SessionDto | null }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.conversation.page;
  const touch = useTouchDevice();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const launcher = useSessionLauncher();
  const { project, isLoading: projectLoading } = useCurrentProject();
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const canCreate = project !== null && !project.isArchived;
  const remoteProjectName = useRemoteProjectName();
  const leftProject = useLeftProjectCheck();
  const sessionSharesEnabled = useCloudFeature("session_shares_v1");
  const roomShareCardsEnabled = useCloudFeature("room_share_cards_v1");
  const projectId = project?.id;
  // 状态筛选与来源写在 URL 的 filter / source 参数里（技术设计 §9.1；会话列表按来源分组与置顶 R1）：可分享、可回退，打开会话时保留。
  // member 参数表示正在查看某个还没接过任务的执行 Agent 的空状态（主理会话成员栏 R5.6）。
  const search = useSearch({ strict: false }) as { filter?: string; source?: string; member?: string };
  const filter: SessionFilter = sessionFilterParam(search.filter) ?? "all";
  const source: SessionSource = sessionSourceParam(search.source) ?? "all";
  const selectedMember = typeof search.member === "string" && search.member.trim() !== "" ? search.member : null;
  // 普通会话与房间任务是服务端按 kind 分开的两份列表：普通筛选里没有房间任务。
  // 普通会话一次取全（按来源分组要看到整份列表，需求 七）；房间任务照旧分页。
  // 打开的是房间任务会话时也取一份房间任务列表：只读说明里「在讨论里查看」要用它对应的房间话题。
  const normalList = useQuery({ ...allSessionsQuery("active", projectId ?? ""), enabled: projectId !== undefined });
  const roomTaskList = useInfiniteQuery({
    ...sessionListQuery("active", "room_task", projectId),
    enabled: projectId !== undefined && (filter === "room-tasks" || session?.kind === "room_task"),
  });
  // 所属项目已不在我的项目列表里的会话（被移出或退出，项目成员与角色 4.6）：列表只按当前项目取，看不到它们，
  // 跨项目取一份本机会话、挑出这些，作为单独的入口（有这类会话时才显示）。
  const allLocalList = useQuery(allSessionsQuery("active"));
  const leftSessions = flattenSessions(allLocalList.data).filter((item) => leftProject(item.project.remoteProjectId));
  const list = filter === "room-tasks" ? roomTaskList : filter === "left-projects" ? allLocalList : normalList;
  const normalItems = flattenSessions(normalList.data);
  const items = filter === "room-tasks" ? flattenSessions(roomTaskList.data) : filter === "left-projects" ? leftSessions : normalItems;
  // 「Lark 看板」切换项：项目接了 Lark 看板，或列表里有挂在 Lark 行上的会话（断开后它们还在，Lark 看板需求 4.11）；地址指定了也显示。
  const boardSource = useBoardSource(projectId ?? "", undefined);
  const larkAvailable = boardSource.available || source === "lark" || normalItems.some((item) => item.externalItem != null);
  const listSearch = (next: { filter: SessionFilter; source: SessionSource }) => ({
    ...(next.filter === "all" ? {} : { filter: next.filter }),
    ...(next.source === "all" ? {} : { source: next.source }),
  });
  const replaceSearch = (next: { filter: SessionFilter; source: SessionSource }) => {
    const nextSearch = listSearch(next);
    if (activeId === null) {
      void navigate({ to: "/sessions", search: nextSearch, replace: true });
    } else {
      void navigate({
        to: "/sessions/$sessionId",
        params: { sessionId: activeId },
        search: selectedMember === null ? nextSearch : { ...nextSearch, member: selectedMember },
        replace: true,
      });
    }
  };
  const setFilter = (next: SessionFilter) => replaceSearch({ filter: next, source });
  const setSource = (next: SessionSource) => replaceSearch({ filter, source: next });

  // 顺序（会话列表拖动排序）：按项目记在本机服务；拖动、移动、恢复都先改界面，失败提示「顺序没保存上」并按本机服务重读。
  const { order, write: writeOrder, ready: orderReady } = useSessionListOrder(projectId, text.orderSaveFailed);
  const mobileChrome = useMemo<PageChrome>(() => {
    if (!phone) return { title: t.shell.nav.sessions };
    if (session !== null) return { hideTopBar: true };
    return {
      title: t.shell.nav.sessions,
      back: false,
      primaryAction: {
        label: t.conversation.list.create,
        icon: <PlusIcon className="size-5" aria-hidden="true" />,
        disabled: !canCreate,
        // 与电脑同一个开工流程（选目录、并行试做、默认分工都在里面；手机端对等修复 F2）。
        onClick: () => {
          if (project !== null) launcher.launch({ kind: "project", remoteProjectId: project.id });
        },
      },
      menu: [
        {
          id: "filter-search",
          label: t.conversation.mobile.list.filterAndSearch,
          icon: <SlidersHorizontalIcon className="size-4.5" aria-hidden="true" />,
          onSelect: () => setMobileFilterOpen(true),
        },
        // 电脑列表头「排序」菜单里的恢复默认顺序（拖过或「移动」过才有；手机端对等修复 F2）。
        ...(orderReady && source === "general" && (order?.get(groupContainer("general"))?.length ?? 0) > 0
          ? [
              {
                id: "reset-order-general",
                label: t.conversation.list.order.resetGeneral,
                icon: <RotateCcwIcon className="size-4.5" aria-hidden="true" />,
                onSelect: () => void writeOrder(groupContainer("general"), []),
              },
            ]
          : []),
        ...(orderReady && [...(order?.values() ?? [])].some((keys) => keys.length > 0)
          ? [
              {
                id: "reset-order-all",
                label: t.conversation.list.order.resetAll,
                icon: <RotateCcwIcon className="size-4.5" aria-hidden="true" />,
                onSelect: () => void writeOrder(undefined, []),
              },
            ]
          : []),
      ],
    };
  }, [phone, session, canCreate, t, project, launcher, orderReady, order, source, writeOrder]);
  usePageChrome(mobileChrome);

  // 置顶（R8）：普通会话按会话、需求会话按整条需求；先改界面，失败回滚并提示。
  const pins = useQuery(sessionPinsQuery()).data?.items ?? [];
  // 列表行上成员徽标、搜索命中提示里的 Agent 名字（主理会话成员栏 R2、R3）。
  const localAgents = useQuery(localAgentsQuery).data;
  const agentNames = useMemo(() => new Map((localAgents?.agents ?? []).map((agent) => [agent.id, agent.displayName])), [localAgents]);
  const setPinned = async (kind: SessionPinKind, targetId: string, pin: boolean) => {
    // 先停掉路上的置顶查询，免得它回来盖掉乐观数据；失败时只撤这一条，不整份换回（别的置顶操作照旧）。
    await queryClient.cancelQueries({ queryKey: sessionPinKeys.list });
    const previous = queryClient.getQueryData<ListSessionPinsResponse>(sessionPinKeys.list)?.items.find(
      (entry) => entry.kind === kind && entry.targetId === targetId,
    );
    const withEntry = (entry: SessionPinDto | undefined) =>
      queryClient.setQueryData<ListSessionPinsResponse>(sessionPinKeys.list, (current) => {
        const rest = (current?.items ?? []).filter((item) => item.kind !== kind || item.targetId !== targetId);
        return { items: entry === undefined ? rest : [entry, ...rest].sort((a, b) => b.pinnedAt - a.pinnedAt) };
      });
    withEntry(pin ? (previous ?? { kind, targetId, pinnedAt: Date.now() }) : undefined);
    // 置顶区拖过时，取消置顶后再置顶的应排最上面（会话列表拖动排序 4.2「新置顶的排最上面」，复核 L1）：从置顶区记下的顺序里拿掉它。
    const pinnedOrder = order.get(PINNED_CONTAINER);
    const key = `${kind}:${targetId}`;
    if (pin && previous === undefined && pinnedOrder?.includes(key) === true) void writeOrder(PINNED_CONTAINER, pinnedOrder.filter((entry) => entry !== key));
    try {
      if (pin) await api.pinSessionListItem(kind, targetId);
      else await api.unpinSessionListItem(kind, targetId);
    } catch (cause) {
      withEntry(previous);
      reportFailure(cause, { surface: "action", title: pin ? text.pinFailed : text.unpinFailed });
    } finally {
      void queryClient.invalidateQueries({ queryKey: sessionPinKeys.list });
    }
  };


  // 老会话没记需求编号或标题（本机迁移 014 之前开的）：只替缺的需求按 id 查一次详情，与需求页共用缓存（需求 4.9）。
  // 查不到（需求删了）的不随窗口聚焦反复重查。
  const missingRequirementIds = requirementsMissingSnapshot(normalItems).slice(0, FALLBACK_LOOKUP_MAX);
  const fallbackResults = useQueries({
    queries: missingRequirementIds.map((id) => ({ ...requirementQuery(id), retry: false, staleTime: 5 * 60_000, refetchOnWindowFocus: false })),
  });
  const groupFallbacks = new Map<string, GroupFallback>();
  missingRequirementIds.forEach((id, index) => {
    const found = fallbackResults[index]?.data;
    if (found !== undefined) groupFallbacks.set(id, { number: found.number, title: found.title });
  });

  // 标记与备注（会话列表标记与备注卡片）：先改界面、失败只撤这一条；标成已完成、自动取消已完成时提示并可撤销（4.5、4.7）。
  // 提示里的名字：会话用标题，需求组同组头（编号 + 标题）。
  const markTargetName = (mark: SessionMarkDto): string | null => {
    if (mark.kind === "session") {
      const found = normalItems.find((item) => item.id === mark.targetId);
      return found === undefined ? null : found.title || t.conversation.untitled;
    }
    // 组名同组头：取组里会话记下的编号与标题，没有就用补来的（需求 4.9）。不在当前项目的列表里：不提示。
    const holder =
      mark.kind === "external_item"
        ? normalItems.find((item) => item.externalItem?.externalItemId === mark.targetId)
        : normalItems.find((item) => item.externalItem == null && item.requirement?.remoteRequirementId === mark.targetId);
    if (holder === undefined) return null;
    const snapshot = mark.kind === "external_item" ? holder.externalItem : holder.requirement;
    const fallback = groupFallbacks.get(mark.targetId);
    const number = snapshot?.number ?? fallback?.number ?? null;
    const title = snapshot?.title ?? fallback?.title ?? null;
    const code = number === null ? null : sourceGroupNumber({ kind: mark.kind, number });
    return [code, title].filter((part): part is string => part !== null && part !== "").join(" ") || t.conversation.list.group.untitled;
  };
  const { marks, update: updateMark, endMany, ready: marksReady } = useSessionMarks(markTargetName);

  // 组头 [+]：组里的编号、标题已经按补来的填好（buildSourceList）；主题的写法同需求详情、Lark 行详情的「开工」。
  const startInGroup = (group: SourceGroup) => {
    if (project === null || group.targetId === null) return;
    const code = sourceGroupNumber(group);
    const title = group.title ?? "";
    if (group.kind === "requirement") {
      const subject = [code, title === "" ? null : title].filter((part): part is string => part !== null).join(" ");
      launcher.launch({ kind: "requirement", remoteProjectId: project.id, requirementId: group.targetId, subject });
      return;
    }
    const row = group.externalItem;
    if (group.kind !== "external_item" || row === null) return;
    launcher.launch({
      kind: "external",
      remoteProjectId: project.id,
      recordId: row.recordId,
      baseToken: row.baseToken,
      tableId: row.tableId,
      title,
      subject: [code, title === "" ? t.larkBoard.session.untitled : title].filter((part): part is string => part !== null).join(" "),
    });
  };
  // 组头「打开需求」：SuDuo 需求详情页 / Lark 行详情页（带上它所在的表）。
  const openGroup = (group: SourceGroup) => {
    if (project === null || group.targetId === null) return;
    if (group.kind === "requirement") {
      const ref = group.number ?? group.targetId;
      void navigate({ to: "/p/$projectId/requirements/$number", params: { projectId: project.id, number: String(ref) } });
      return;
    }
    const row = group.externalItem;
    if (group.kind !== "external_item" || row === null) return;
    void navigate({
      to: "/p/$projectId/requirements/lark/$recordId",
      params: { projectId: project.id, recordId: row.recordId },
      search: { base: row.baseToken, table: row.tableId },
    });
  };
  // 会话列表的搜索词带过语言切换的重建（i18n/carry.ts）。
  const carriedKeyword = useCarried<string>("session-list-keyword");
  const [keyword, setKeyword] = useState(carriedKeyword ?? "");
  useCarrySource("session-list-keyword", () => keyword);
  const [pendingDelete, setPendingDelete] = useState<SessionListItemDto | null>(null);
  // 要删的会话往下还有会话时（委派、接着做），问是否连带删除（需求 R11），默认连带。
  const [deleteChildren, setDeleteChildren] = useState(true);
  const deleteTarget = useQuery({
    queryKey: ["session-delete-target", pendingDelete?.id],
    queryFn: () => api.getSession(pendingDelete?.id ?? ""),
    enabled: pendingDelete !== null,
    staleTime: 0,
  });
  const descendantCount = pendingDelete === null ? 0 : (deleteTarget.data?.links?.descendantCount ?? 0);
  const activeId = session?.id ?? null;

  // 当前项目跟到打开的会话所属项目：按会话建时记下的所属项目（会话上下文），不按目录反查——
  // 一个目录可以关联多个项目，换过服务器后目录也可能关联着别的项目。每个会话只跟一次，
  // 之后在左上角换项目由切换器收起会话，不会被这里拉回去。
  const sessionContext = useQuery({
    queryKey: sessionKeys.context(activeId ?? ""),
    queryFn: () => api.getSessionContext(activeId ?? ""),
    enabled: activeId !== null,
    staleTime: 60_000,
  });
  const followedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (session === null) {
      followedSessionRef.current = null;
      return;
    }
    const context = sessionContext.data;
    if (context === undefined || context.sessionId !== session.id || followedSessionRef.current === session.id) return;
    followedSessionRef.current = session.id;
    const owner = context.remoteProjectId;
    if (owner !== null && owner !== projectId) rememberProjectId(owner);
  }, [sessionContext.data, projectId, session]);
  const activeItem =
    activeId === null
      ? undefined
      : (items.find((item) => item.id === activeId) ??
        flattenSessions(normalList.data).find((item) => item.id === activeId) ??
        flattenSessions(roomTaskList.data).find((item) => item.id === activeId) ??
        leftSessions.find((item) => item.id === activeId));
  // 打开的会话所属项目已不在我的项目列表里：会话照常（本机私有），顶上说明 SuDuo 工具读写不了这个项目了。
  const activeLeftProject = sessionContext.data?.sessionId === activeId && leftProject(sessionContext.data?.remoteProjectId ?? null);

  /**
   * 选中会话的实时运行态：SessionRuntime 经 SSE 得到后回传。会话激活一变就清零（绘制前），
   * 新 Runtime 首次回传之前不拿上一次激活残留的值冒充实时值；字段相等时复用旧对象。
   */
  const [live, setLive] = useState<SessionLiveRunState | null>(null);
  useLayoutEffect(() => setLive(null), [activeId]);
  const onRunStateChange = useCallback((next: SessionLiveRunState) => {
    setLive((current) =>
      current !== null &&
      current.sessionId === next.sessionId &&
      current.running === next.running &&
      current.pendingApprovals === next.pendingApprovals &&
      current.lastTurnOutcome === next.lastTurnOutcome
        ? current
        : next,
    );
  }, []);
  // 选中会话的运行态变了（开始 / 结束 / 等审批），列表的摘要、排序、最后一句随之刷新。
  const liveKey = live === null ? null : `${live.sessionId}:${live.running}:${live.pendingApprovals}:${live.lastTurnOutcome ?? ""}`;
  useEffect(() => {
    if (liveKey === null) return;
    void queryClient.invalidateQueries({ queryKey: sessionKeys.all });
    // 发了消息、开始跑：本机服务可能刚自动取消了「已完成」（会话列表标记与备注卡片 4.7）。
    void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
  }, [liveKey, queryClient]);

  // 关联需求（会话头的入口用）：开工版本、新版 / 旧版会话等由会话页自己读会话上下文接口。
  const linkedRequirement: LinkedRequirement | null =
    activeItem?.requirement == null
      ? null
      : {
          id: activeItem.requirement.remoteRequirementId,
          number: activeItem.requirement.number,
          title: activeItem.requirement.title,
        };

  // 列表栏：可拖宽、记住宽度；按钮 / ⌘B / 命令面板均可收起与展开（输入框里不拦截 ⌘B）。
  const listPanel = usePanelRef();
  const layout = useDefaultLayout({ id: "suduo.sessions.layout", panelIds: ["session-list", "session-main"], storage: safeLocalStorage });
  const [listCollapsed, setListCollapsed] = useState(() => layout.defaultLayout?.["session-list"] === 0);
  const collapseList = useCallback(() => {
    listPanel.current?.collapse();
    setListCollapsed(true);
  }, [listPanel]);
  const expandList = useCallback(() => {
    listPanel.current?.expand();
    setListCollapsed(false);
  }, [listPanel]);
  const toggleListRef = useRef<() => void>(() => undefined);
  toggleListRef.current = () => {
    const panel = listPanel.current;
    const collapsedNow = listCollapsed || panel?.isCollapsed() === true;
    if (collapsedNow) expandList();
    else collapseList();
  };
  useEffect(() => registerSessionListToggle(() => toggleListRef.current()), []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "b" || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      event.preventDefault();
      toggleListRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 归档、删除时本机服务顺带取消普通会话的置顶（R10）、删掉会话的标记（会话列表标记与备注卡片 R12）：一起刷新。
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: sessionKeys.all });
    void queryClient.invalidateQueries({ queryKey: sessionPinKeys.list });
    void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
  };

  /** 在列表缓存里原地改一条（乐观更新 / 会话头改名后的同步）；返回改之前的缓存，失败时用来回滚。 */
  const patchListItem = (id: string, patch: Partial<SessionListItemDto>) => {
    const before = queryClient.getQueriesData<SessionListData>({ queryKey: sessionKeys.all });
    for (const [key, data] of before) {
      // ["sessions"] 前缀下还有会话上下文等不分页的缓存，只改会话列表（patchSessionListData 对其他缓存返回 undefined）。
      const next = patchSessionListData(data, id, patch);
      if (next !== undefined) queryClient.setQueryData<SessionListData>(key, next);
    }
    return before;
  };

  // 改名先改界面，失败回滚并提示（技术设计 §6.3）。
  const rename = async (item: SessionListItemDto, title: string) => {
    const before = patchListItem(item.id, { title });
    try {
      await api.updateSession(item.id, { title });
      refresh();
    } catch (cause) {
      for (const [key, data] of before) queryClient.setQueryData(key, data);
      reportFailure(cause, { surface: "action", title: text.renameFailed });
    }
  };

  // 归档可逆：不弹确认，给「撤销」（技术设计 §6）。归档时本机服务可能取消了置顶（普通会话自己的；需求下最后一个会话时是整条需求的），
  // 撤销时再置顶：还在的保持原位，被取消的排到置顶区最上面。
  const archive = async (item: SessionListItemDto) => {
    const target = pinTargetOf(item);
    const wasPinned = pins.some((pin) => pin.kind === target.kind && pin.targetId === target.targetId);
    try {
      await api.updateSession(item.id, { state: "archived" });
      if (item.id === activeId) void navigate({ to: "/sessions", search: listSearch({ filter, source }) });
      refresh();
      showMessage(text.archived(item.title || t.conversation.untitled), "success", {
        action: {
          label: text.undo,
          onClick: () =>
            void (async () => {
              try {
                await api.updateSession(item.id, { state: "active" });
              } catch (cause) {
                reportFailure(cause, { surface: "action", title: text.undoArchiveFailed });
                return;
              }
              try {
                if (wasPinned) await api.pinSessionListItem(target.kind, target.targetId);
              } catch (cause) {
                reportFailure(cause, { surface: "action", title: text.pinFailed });
              } finally {
                refresh();
              }
            })(),
        },
      });
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.archiveFailed });
    }
  };

  // 删除不可逆：二次确认，默认焦点在「取消」。
  const confirmDelete = async () => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (target === null) return;
    try {
      await api.deleteSession(target.id, { withChildren: descendantCount > 0 && deleteChildren });
      if (target.id === activeId) void navigate({ to: "/sessions", search: listSearch({ filter, source }) });
      refresh();
      showMessage(text.deleted(target.title || t.conversation.untitled), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.deleteFailed });
    }
  };

  const listError =
    list.isError && list.data === undefined ? (
      <div className="p-2">
        <RegionError
          kind={classifyFailure(list.error).kind}
          message={text.listFailed(classifyFailure(list.error).message)}
          busy={list.isFetching}
          onRetry={() => void list.refetch()}
        />
      </div>
    ) : null;

  const sessionListNode = (
    <SessionList
      items={items}
      source={source}
      onSourceChange={setSource}
      larkAvailable={larkAvailable}
      pins={pins}
      onPin={(kind, targetId) => void setPinned(kind, targetId, true)}
      onUnpin={(kind, targetId) => void setPinned(kind, targetId, false)}
      collapseScope={projectId ?? ""}
      onNewSessionInGroup={startInGroup}
      onOpenGroup={openGroup}
      groupFallbacks={groupFallbacks}
      order={order}
      // 顺序读到了才能拖、才有恢复（复核 L2：没读到时按默认顺序整处重写会盖掉记下的）。
      {...(orderReady
        ? { onReorder: (container: string, keys: string[]) => void writeOrder(container, keys), onResetOrder: (container?: string) => void writeOrder(container, []) }
        : {})}
      marks={marks}
      marksReady={marksReady}
      onUpdateMark={updateMark}
      onEndMany={(targets) => void endMany(targets)}
      {...(project === null ? {} : { boardProjectId: project.id })}
      projectName={(item) => remoteProjectName(item.project.remoteProjectId, item.project.name) ?? item.project.name}
      leftProject={(item) => leftProject(item.project.remoteProjectId)}
      loading={filter === "left-projects" ? allLocalList.isPending : projectLoading || (projectId !== undefined && list.isPending)}
      leftProjectCount={leftSessions.length}
      error={listError}
      hasMore={filter === "room-tasks" && roomTaskList.hasNextPage}
      loadingMore={filter === "room-tasks" && roomTaskList.isFetchingNextPage}
      activeSessionId={activeId}
      live={live}
      filter={filter}
      keyword={keyword}
      canCreate={canCreate}
      createDisabledReason={project === null ? text.createDisabled.noProject : text.createDisabled.archivedProject}
      onFilterChange={setFilter}
      onKeywordChange={setKeyword}
      onLoadMore={() => void roomTaskList.fetchNextPage()}
      onOpen={(item) =>
        void navigate({ to: "/sessions/$sessionId", params: { sessionId: item.id }, search: listSearch({ filter, source }) })
      }
      onCreate={() => {
        if (project !== null) launcher.launch({ kind: "project", remoteProjectId: project.id });
      }}
      onRename={(item, title) => void rename(item, title)}
      onArchive={(item) => void archive(item)}
      onDelete={(item) => {
        setDeleteChildren(true);
        setPendingDelete(item);
      }}
      countItems={normalItems}
      agentNames={agentNames}
      onOpenRoom={(item) => {
        const task = item.roomTask;
        if (task == null) return;
        void navigate({
          to: "/p/$projectId/rooms/$roomId",
          params: { projectId: task.remoteProjectId, roomId: task.roomId },
          search: { thread: task.threadRootId },
        });
      }}
      {...(phone ? {} : { onCollapse: collapseList })}
    />
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="sessions-workbench">
      {phone ? (
        session === null ? (
          <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background" data-testid="mobile-sessions-list-page">
            {sessionListNode}
          </div>
        ) : (
          <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background" aria-label={text.regionLabel} data-testid="mobile-session-detail-page">
            {activeLeftProject ? (
              <p className="m-0 flex items-start gap-2 border-b border-border bg-muted px-4 py-2 text-small text-muted-foreground" role="status" data-testid="session-left-project-notice">
                <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{t.projectMembers.sessions.notice}</span>
              </p>
            ) : null}
            <SessionRuntime
              key={session.id}
              projectId={session.projectId}
              sessionId={session.id}
              selectedMember={selectedMember}
              routeSearch={listSearch({ filter, source })}
              onRunStateChange={onRunStateChange}
              linkedRequirement={linkedRequirement}
              roomTask={activeItem?.roomTask ?? null}
              sessionSharesEnabled={sessionSharesEnabled}
              roomShareCardsEnabled={roomShareCardsEnabled}
              {...(activeItem === undefined ? {} : { listTitle: activeItem.title })}
              onSessionChanged={(saved) => patchListItem(saved.id, { title: saved.title })}
            />
          </section>
        )
      ) : (
      <PanelGroup orientation="horizontal" className="min-h-0 flex-1" defaultLayout={layout.defaultLayout} onLayoutChanged={layout.onLayoutChanged}>
        <Panel
          id="session-list"
          panelRef={listPanel}
          defaultSize={280}
          minSize={220}
          maxSize={420}
          collapsible
          collapsedSize={0}
          onResize={() => {
            const panel = listPanel.current;
            if (panel !== null) setListCollapsed(panel.isCollapsed());
          }}
        >
          <div className="h-full min-w-0 overflow-hidden border-r border-border bg-background">
            {sessionListNode}
          </div>
        </Panel>
        <PanelSeparator className="w-px bg-border outline-none transition-colors hover:bg-primary focus-visible:bg-primary data-[separator=active]:bg-primary" />
        <Panel id="session-main" minSize={480}>
          <section className="flex h-full min-w-0 flex-col" aria-label={text.regionLabel}>
            {session !== null && activeLeftProject ? (
              <p className="m-0 flex items-start gap-2 border-b border-border bg-muted px-4 py-2 text-small text-muted-foreground" role="status" data-testid="session-left-project-notice">
                <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{t.projectMembers.sessions.notice}</span>
              </p>
            ) : null}
            {session !== null ? (
              <SessionRuntime
                key={session.id}
                projectId={session.projectId}
                sessionId={session.id}
                selectedMember={selectedMember}
                routeSearch={listSearch({ filter, source })}
                onRunStateChange={onRunStateChange}
                linkedRequirement={linkedRequirement}
                roomTask={activeItem?.roomTask ?? null}
                sessionSharesEnabled={sessionSharesEnabled}
                roomShareCardsEnabled={roomShareCardsEnabled}
                {...(activeItem === undefined ? {} : { listTitle: activeItem.title })}
                onSessionChanged={(saved) => patchListItem(saved.id, { title: saved.title })}
                {...(listCollapsed ? { onExpandSessionList: expandList } : {})}
              />
            ) : (
              <div className="relative flex flex-1 flex-col items-center justify-center gap-2 p-9 text-center">
                {listCollapsed ? (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    type="button"
                    className="absolute top-3 left-3"
                    aria-label={t.conversation.list.expand}
                    title={touch ? t.conversation.list.expand : t.conversation.list.expandTitle}
                    data-testid="session-list-expand"
                    onClick={expandList}
                  >
                    <PanelLeftOpenIcon />
                  </Button>
                ) : null}
                <MessagesSquareIcon className="size-6 text-subtle-foreground" aria-hidden="true" />
                <h2 className="m-0 text-section font-semibold text-foreground">{text.placeholder.title}</h2>
                <p className="m-0 max-w-[380px] text-small text-muted-foreground">
                  {touch ? text.placeholder.descriptionTouch : text.placeholder.description}
                </p>
              </div>
            )}
          </section>
        </Panel>
      </PanelGroup>
      )}
      {phone ? (
        <MobileSessionFilterSheet
          open={mobileFilterOpen}
          onOpenChange={setMobileFilterOpen}
          keyword={keyword}
          onKeywordChange={setKeyword}
          source={source}
          onSourceChange={setSource}
          larkAvailable={larkAvailable}
        />
      ) : null}
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title={text.deleteConfirm.title(pendingDelete?.title || t.conversation.untitled)}
        description={text.deleteConfirm.description}
        confirmLabel={text.deleteConfirm.confirm}
        onConfirm={() => void confirmDelete()}
        // 往下有没有会话还没查到时先别删（不然会只删它自己、也没问连带）；查不到就当没有。
        confirmDisabled={pendingDelete !== null && deleteTarget.isPending}
      >
        {descendantCount > 0 ? (
          <div className="flex items-start gap-2 text-small">
            <Checkbox
              id="delete-with-children"
              className="mt-0.5"
              checked={deleteChildren}
              onCheckedChange={(value) => setDeleteChildren(value === true)}
              data-testid="delete-with-children"
            />
            <label htmlFor="delete-with-children" className="cursor-pointer text-foreground">
              {text.deleteConfirm.withChildren(descendantCount)}
            </label>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}

/** 本地存储不可用时静默退化为不记忆宽度。 */
const safeLocalStorage = {
  getItem(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // 记不住宽度不影响使用。
    }
  },
};
