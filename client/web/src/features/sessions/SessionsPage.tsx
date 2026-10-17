import type { SessionDto, SessionListItemDto } from "@suduo/client-contracts";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Group as PanelGroup, Panel, Separator as PanelSeparator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { api } from "../../api/client.js";
import { rememberProjectId, useCurrentProject, useRemoteProjectName } from "../../app/project-context.js";
import { SessionRuntime } from "../../app/SessionRuntime.js";
import { useSessionLauncher } from "../../app/shell/SessionLauncher.js";
import type { LinkedRequirement } from "../../components/RequirementMaterials.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, RegionError } from "../../feedback/components/index.js";
import { Checkbox } from "@/components/ui/checkbox";
import { reportFailure } from "../../feedback/report.js";
import { useCarried, useCarrySource, useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import type { SessionLiveRunState } from "../../ui/session-status.js";
import { SessionList } from "./SessionList.js";
import { sessionBoard, showScopeToggle, useBoardScope } from "../rooms/board-scope.js";
import { flattenSessions, sessionKeys, sessionListQuery, type SessionFilter, type SessionListData } from "./session-list.js";

/**
 * 会话页（需求 §4.5）：会话列表（默认 280px）｜会话（对话 + 检查面板），列表可拖宽、⌘B 收起。
 * 列表只列当前项目的会话（用户 2026-10-01 改口径）；打开别的项目的会话（从我的工作、需求页等处跳来）时，
 * 当前项目跟到会话所属项目。列表栏常驻，右侧会话按 key=sessionId 重挂，切会话时列表的搜索与筛选不丢。
 */
export function SessionsPage({ session }: { session: SessionDto | null }) {
  const t = useT();
  const text = t.conversation.page;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const launcher = useSessionLauncher();
  const { project, isLoading: projectLoading } = useCurrentProject();
  const remoteProjectName = useRemoteProjectName();
  const projectId = project?.id;
  // 筛选写在 URL 的 filter 参数里（技术设计 §9.1）：可分享、可回退，打开会话时保留。
  const search = useSearch({ strict: false }) as { filter?: "running" | "needs-me" | "room-tasks" };
  const filter: SessionFilter = search.filter ?? "all";
  // 普通会话与房间任务是服务端按 kind 分开的两份列表：普通筛选里没有房间任务。
  // 打开的是房间任务会话时也取一份房间任务列表：只读说明里「在讨论里查看」要用它对应的房间话题。
  const normalList = useInfiniteQuery({ ...sessionListQuery("active", "normal", projectId), enabled: projectId !== undefined });
  const roomTaskList = useInfiniteQuery({
    ...sessionListQuery("active", "room_task", projectId),
    enabled: projectId !== undefined && (filter === "room-tasks" || session?.kind === "room_task"),
  });
  const list = filter === "room-tasks" ? roomTaskList : normalList;
  const allItems = flattenSessions(list.data);
  const allNormalItems = flattenSessions(normalList.data);
  // 会话列表跟着当前看板（需求看板接入 Lark X5，R14）：SuDuo 看板下是需求会话与项目会话，Lark 看板下是 Lark 行会话与项目会话；
  // 可切「全部」。房间任务不分看板。正在看的会话总在列表里。
  const boardScope = useBoardScope("sessions", projectId ?? "");
  const inScope = (item: SessionListItemDto) => item.id === session?.id || boardScope.matches(sessionBoard(item));
  const items = filter === "room-tasks" ? allItems : allItems.filter(inScope);
  const normalItems = allNormalItems.filter(inScope);
  const scopeToggle = filter !== "room-tasks" && showScopeToggle(boardScope, allNormalItems.map(sessionBoard));
  const setFilter = (next: SessionFilter) => {
    const nextSearch = next === "all" ? {} : { filter: next };
    if (activeId === null) void navigate({ to: "/sessions", search: nextSearch, replace: true });
    else void navigate({ to: "/sessions/$sessionId", params: { sessionId: activeId }, search: nextSearch, replace: true });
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
        flattenSessions(roomTaskList.data).find((item) => item.id === activeId));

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
    if (liveKey !== null) void queryClient.invalidateQueries({ queryKey: sessionKeys.all });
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

  // 列表栏：可拖宽、记住宽度；⌘B 收起 / 展开（输入框里不拦截）。
  const listPanel = usePanelRef();
  const layout = useDefaultLayout({ id: "suduo.sessions.layout", panelIds: ["session-list", "session-main"], storage: safeLocalStorage });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "b" || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      event.preventDefault();
      const panel = listPanel.current;
      if (panel === null) return;
      if (panel.isCollapsed()) panel.expand();
      else panel.collapse();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [listPanel]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: sessionKeys.all });

  /** 在列表缓存里原地改一条（乐观更新 / 会话头改名后的同步）；返回改之前的缓存，失败时用来回滚。 */
  const patchListItem = (id: string, patch: Partial<SessionListItemDto>) => {
    const before = queryClient.getQueriesData<SessionListData>({ queryKey: sessionKeys.all });
    for (const [key, data] of before) {
      if (data === undefined) continue;
      queryClient.setQueryData<SessionListData>(key, {
        ...data,
        pages: data.pages.map((page) => ({ ...page, items: page.items.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) })),
      });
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

  // 归档可逆：不弹确认，给「撤销」（技术设计 §6）。
  const archive = async (item: SessionListItemDto) => {
    try {
      await api.updateSession(item.id, { state: "archived" });
      if (item.id === activeId) void navigate({ to: "/sessions" });
      refresh();
      showMessage(text.archived(item.title || t.conversation.untitled), "success", {
        action: {
          label: text.undo,
          onClick: () =>
            void api
              .updateSession(item.id, { state: "active" })
              .then(refresh)
              .catch((cause: unknown) => reportFailure(cause, { surface: "action", title: text.undoArchiveFailed })),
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
      if (target.id === activeId) void navigate({ to: "/sessions" });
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

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="sessions-workbench">
      <PanelGroup orientation="horizontal" className="min-h-0 flex-1" defaultLayout={layout.defaultLayout} onLayoutChanged={layout.onLayoutChanged}>
        <Panel id="session-list" panelRef={listPanel} defaultSize={280} minSize={220} maxSize={420} collapsible collapsedSize={0}>
          <div className="h-full min-w-0 overflow-hidden border-r border-border bg-background">
            <SessionList
              items={items}
              boardScope={scopeToggle ? { board: boardScope.board, scope: boardScope.scope, onChange: boardScope.setScope } : null}
              projectName={(item) => remoteProjectName(item.project.remoteProjectId, item.project.name) ?? item.project.name}
              loading={projectLoading || (projectId !== undefined && list.isPending)}
              error={listError}
              hasMore={list.hasNextPage}
              loadingMore={list.isFetchingNextPage}
              activeSessionId={activeId}
              live={live}
              filter={filter}
              keyword={keyword}
              canCreate={project !== null && !project.isArchived}
              createDisabledReason={project === null ? text.createDisabled.noProject : text.createDisabled.archivedProject}
              onFilterChange={setFilter}
              onKeywordChange={setKeyword}
              onLoadMore={() => void list.fetchNextPage()}
              onOpen={(item) =>
                void navigate({ to: "/sessions/$sessionId", params: { sessionId: item.id }, search: filter === "all" ? {} : { filter } })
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
              onOpenRoom={(item) => {
                const task = item.roomTask;
                if (task == null) return;
                void navigate({
                  to: "/p/$projectId/rooms/$roomId",
                  params: { projectId: task.remoteProjectId, roomId: task.roomId },
                  search: { thread: task.threadRootId },
                });
              }}
            />
          </div>
        </Panel>
        <PanelSeparator className="w-px bg-border outline-none transition-colors hover:bg-primary focus-visible:bg-primary data-[separator=active]:bg-primary" />
        <Panel id="session-main" minSize={480}>
          <section className="flex h-full min-w-0 flex-col" aria-label={text.regionLabel}>
            {session !== null ? (
              <SessionRuntime
                key={session.id}
                projectId={session.projectId}
                sessionId={session.id}
                onRunStateChange={onRunStateChange}
                linkedRequirement={linkedRequirement}
                roomTask={activeItem?.roomTask ?? null}
                {...(activeItem === undefined ? {} : { listTitle: activeItem.title })}
                onSessionChanged={(saved) => patchListItem(saved.id, { title: saved.title })}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-9 text-center">
                <MessagesSquareIcon className="size-6 text-subtle-foreground" aria-hidden="true" />
                <h2 className="m-0 text-section font-semibold text-foreground">{text.placeholder.title}</h2>
                <p className="m-0 max-w-[380px] text-small text-muted-foreground">{text.placeholder.description}</p>
              </div>
            )}
          </section>
        </Panel>
      </PanelGroup>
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
