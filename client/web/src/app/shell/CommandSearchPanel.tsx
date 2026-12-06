import { LOCALES } from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Command as CommandPrimitive } from "cmdk";
import {
  ChartColumnIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  InboxIcon,
  KanbanSquareIcon,
  KeyboardIcon,
  LayoutDashboardIcon,
  MessageCircleIcon,
  MessageSquarePlusIcon,
  MessagesSquareIcon,
  MonitorIcon,
  MoonIcon,
  PanelLeftIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  XIcon,
} from "lucide-react";
import { useDeferredValue, useMemo, useRef, useState } from "react";
import { api } from "../../api/client.js";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";
import { Spinner } from "@/components/ui/spinner";
import { StatusIcon } from "@/components/ui/status-icon";
import { cn } from "@/lib/utils";
import { allSessionsQuery, flattenSessions, withoutFoldedChildren } from "../../features/sessions/session-list.js";
import { projectRoomsQuery } from "../../features/rooms/queries.js";
import { SessionStatusDot } from "../../features/sessions/SessionStatusDot.js";
import { sessionUiStatus } from "../../ui/session-status.js";
import { applyThemePreference } from "../../ui/theme.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { rememberProjectId, useCurrentProject } from "../project-context.js";
import { ProjectMark } from "./ProjectSwitcher.js";
import { requirementCode } from "../../features/requirements/format.js";
import { requirementKeys } from "../../features/requirements/keys.js";
import { quickAccessRooms } from "../../features/rooms/model.js";
import { useTouchDevice } from "../touch.js";
import { useSessionLauncher } from "./SessionLauncher.js";
import { keyLabel } from "../shortcuts.js";
import {
  requestProjectAction,
  setShortcutsOpen,
  triggerSessionListToggle,
  useCanToggleSessionList,
} from "./shell-actions.js";

/**
 * 命令的搜索文本：所有语言的显示名与搜索词拼在一起，中文、英文都能搜到同一条命令；
 * 显示仍用当前语言（中英双语技术设计 §4.3）。
 */
function searchText(pick: (messages: Messages) => string): string {
  return LOCALES.map((locale) => pick(messagesFor(locale)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

type NavCommand = "myWork" | "desk" | "requirements" | "rooms" | "sessions" | "overview" | "settings";
type ActionCommand = keyof Messages["shell"]["commandPalette"]["actions"];

const navSearch = (key: NavCommand) =>
  searchText((m) => `${m.shell.nav[key]} ${m.shell.commandPalette.keywords[key]}`);
const actionSearch = (key: ActionCommand) =>
  searchText((m) => `${m.shell.commandPalette.actions[key]} ${m.shell.commandPalette.keywords[key]}`);

/**
 * 全局搜索与命令面板主体（手机端适配技术设计 §2.7）：
 * - `variant="dialog"`：电脑 ⌘K 对话框使用，保持既有搜索范围与快捷键提示；
 * - `variant="page"`：手机全屏搜索页 `/search` 使用，按需求、会话、讨论、跳转、命令分组展示。
 */
export function CommandSearchPanel({
  variant = "dialog",
  enabled = true,
  query: controlledQuery,
  onQueryChange,
  onToggleSidebar,
  onCancel,
  onDone,
}: {
  variant?: "dialog" | "page";
  enabled?: boolean;
  query?: string;
  onQueryChange?: (value: string) => void;
  onToggleSidebar?: () => void;
  /** 手机全屏搜索页的「取消」回调。 */
  onCancel?: () => void;
  onDone(): void;
}) {
  const canToggleSessionList = useCanToggleSessionList();
  const t = useT();
  const nav = t.shell.nav;
  const text = t.shell.commandPalette;
  const mobile = t.shell.mobile;
  const mobileGroups = mobile.searchGroups;
  const navigate = useNavigate();
  const { project, projects } = useCurrentProject();
  const launcher = useSessionLauncher();
  const [internalQuery, setInternalQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const query = controlledQuery ?? internalQuery;
  const setQuery = (next: string) => {
    if (controlledQuery === undefined) setInternalQuery(next);
    onQueryChange?.(next);
  };
  const deferred = useDeferredValue(query.trim());
  const isPage = variant === "page";
  const touch = useTouchDevice();

  const search = useQuery({
    queryKey: requirementKeys.search(project?.id ?? "", deferred),
    queryFn: ({ signal }) =>
      api.listRequirements(project?.id ?? "", { search: deferred, limit: 8 }, { signal }),
    enabled: enabled && project !== null && deferred.length > 0,
    staleTime: 15_000,
  });

  const sessionsQuery = useQuery({
    ...allSessionsQuery("active", project?.id ?? ""),
    enabled: isPage && enabled && project !== null,
  });

  const roomsQuery = useQuery({
    ...projectRoomsQuery(project?.id ?? ""),
    enabled: isPage && enabled && project !== null,
  });

  const matchedSessions = useMemo(() => {
    if (!isPage) return [];
    const items = flattenSessions(sessionsQuery.data);
    const term = deferred.toLowerCase();
    // 没输关键字时只列最上层的会话，子会话收在发起会话里（成员栏二期 R7.5）；搜的时候照样能搜到子会话。
    const filtered =
      term === ""
        ? withoutFoldedChildren(items, (item) => item)
        : items.filter((item) => {
            const title = (item.title ?? "").toLowerCase();
            const reqTitle = (item.requirement?.title ?? "").toLowerCase();
            const reqCode =
              item.requirement?.number !== null && item.requirement?.number !== undefined
                ? requirementCode(item.requirement.number).toLowerCase()
                : "";
            return title.includes(term) || reqTitle.includes(term) || reqCode.includes(term);
          });
    return filtered.slice(0, 6);
  }, [deferred, isPage, sessionsQuery.data]);

  const matchedRooms = useMemo(() => {
    if (!isPage) return [];
    // 和电脑上的悬浮入口同一个顺序：@ 我的 > 有未读的 > 其余（手机端对等修复 F6）。
    const items = quickAccessRooms(roomsQuery.data?.items ?? []);
    const term = deferred.toLowerCase();
    const filtered =
      term === ""
        ? items
        : items.filter((room) => room.name.toLowerCase().includes(term));
    return filtered.slice(0, 6);
  }, [deferred, isPage, roomsQuery.data]);

  const run = (action: () => void) => () => {
    setQuery("");
    onDone();
    action();
  };

  const itemClass = isPage
    ? // 触屏上 cmdk 默认选中第一项的底色像「按住了」，只在有键盘 / 鼠标时显示；手指按下时给反馈（UI 走查）。
      "min-h-12 rounded-none px-3.5 py-2.5 text-body data-[selected=true]:bg-muted touch:data-[selected=true]:bg-transparent touch:active:bg-muted"
    : undefined;
  const groupClass = isPage
    ? "mb-4 [&_[cmdk-group-heading]]:px-1 [&_[cmdk-group-heading]]:pt-0 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-subtle-foreground [&_[cmdk-group-items]]:overflow-hidden [&_[cmdk-group-items]]:rounded-lg [&_[cmdk-group-items]]:border [&_[cmdk-group-items]]:border-border [&_[cmdk-group-items]]:bg-card [&_[cmdk-group-items]]:divide-y [&_[cmdk-group-items]]:divide-border"
    : undefined;

  return (
    <Command loop className={cn(isPage && "flex min-h-0 flex-1 flex-col bg-background")}>
      {isPage ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-2 pt-[calc(var(--safe-top)+8px)]">
          <div className="relative flex min-w-0 flex-1 items-center">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute left-3 size-4 text-subtle-foreground"
            />
            <CommandPrimitive.Input
              ref={inputRef}
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder={text.placeholder}
              aria-label={text.title}
              data-testid="mobile-search-input"
              className="h-11 w-full min-w-0 rounded-md border border-input bg-muted pr-10 pl-9 text-[16px] text-foreground outline-none placeholder:text-subtle-foreground focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary-soft"
            />
            {query === "" ? null : (
              <button
                type="button"
                aria-label={mobile.searchClear}
                data-testid="mobile-search-clear"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                className="absolute right-0 inline-flex size-11 items-center justify-center rounded-sm text-subtle-foreground hover:text-foreground"
              >
                <XIcon className="size-4" aria-hidden="true" />
              </button>
            )}
          </div>
          {onCancel === undefined ? null : (
            <button
              type="button"
              data-testid="mobile-search-cancel"
              onClick={onCancel}
              className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-sm px-2 text-body font-medium text-foreground active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              {mobile.searchCancel}
            </button>
          )}
        </div>
      ) : (
        <CommandInput value={query} onValueChange={setQuery} placeholder={text.placeholder} />
      )}
      <CommandList className={cn(isPage ? "min-h-0 max-h-none flex-1 px-4 pt-3 pb-[calc(var(--safe-bottom)+16px)]" : "max-h-[420px]")}>
        <CommandEmpty>
          {search.isFetching ? (
            <span className="inline-flex items-center gap-2">
              <Spinner />
              {text.searching}
            </span>
          ) : (
            text.noMatch
          )}
        </CommandEmpty>

        {project !== null && deferred.length > 0 && (search.data?.items.length ?? 0) > 0 ? (
          <CommandGroup heading={isPage ? mobileGroups.requirements : text.requirementsIn(project.name)} className={groupClass}>
            {search.data?.items.map((item) => (
              <CommandItem
                key={item.id}
                value={`${query} ${requirementCode(item.number)} ${item.title} ${item.id}`}
                className={itemClass}
                onSelect={run(() =>
                  void navigate({
                    to: "/p/$projectId/requirements/$number",
                    params: { projectId: project.id, number: String(item.number) },
                  }),
                )}
              >
                <StatusIcon status={item.status} />
                <span className="w-16 shrink-0 font-mono text-caption text-subtle-foreground">
                  {requirementCode(item.number)}
                </span>
                <span className="flex-1 truncate">{item.title}</span>
                {isPage ? <ChevronRightIcon className="size-4 text-subtle-foreground" /> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}

        {isPage && matchedSessions.length > 0 ? (
          <CommandGroup heading={mobileGroups.sessions} className={groupClass}>
            {matchedSessions.map((item) => {
              const title = item.title || t.shell.sessionLauncher.untitled;
              const status = sessionUiStatus(item, 0, 0, item.runStatus);
              return (
                <CommandItem
                  key={item.id}
                  value={`${query} ${title} ${item.id}`}
                  className={itemClass}
                  onSelect={run(() =>
                    void navigate({
                      to: "/sessions/$sessionId",
                      params: { sessionId: item.id },
                    }),
                  )}
                >
                  <SessionStatusDot status={status} />
                  <span className="flex-1 truncate">{title}</span>
                  <ChevronRightIcon className="size-4 text-subtle-foreground" />
                </CommandItem>
              );
            })}
          </CommandGroup>
        ) : null}

        {isPage && project !== null && matchedRooms.length > 0 ? (
          <CommandGroup heading={mobileGroups.rooms} className={groupClass}>
            {matchedRooms.map((room) => (
              <CommandItem
                key={room.id}
                value={`${query} ${room.name} ${room.id}`}
                className={itemClass}
                onSelect={run(() =>
                  void navigate({
                    to: "/p/$projectId/rooms/$roomId",
                    params: { projectId: project.id, roomId: room.id },
                  }),
                )}
              >
                <MessageCircleIcon />
                <span className="flex-1 truncate">{room.name}</span>
                {room.viewer.mentionCount > 0 ? (
                  <span
                    className="inline-flex shrink-0 items-center rounded-xs bg-primary-soft px-1.5 py-0.5 text-caption leading-none font-semibold text-primary-text"
                    data-testid="search-room-mention"
                  >
                    {t.rooms.list.mentionMe}
                  </span>
                ) : null}
                {room.viewer.unreadCount > 0 ? (
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary-soft px-1.5 text-caption font-semibold text-primary-text">
                    {room.viewer.unreadCount > 99 ? "99+" : room.viewer.unreadCount}
                  </span>
                ) : (
                  <ChevronRightIcon className="size-4 text-subtle-foreground" />
                )}
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}

        <CommandGroup heading={isPage ? mobileGroups.goTo : text.groups.goTo} className={groupClass}>
          <CommandItem value={navSearch("myWork")} className={itemClass} onSelect={run(() => void navigate({ to: "/my" }))}>
            <InboxIcon />
            {nav.myWork}
          </CommandItem>
          <CommandItem value={navSearch("desk")} className={itemClass} onSelect={run(() => void navigate({ to: "/desk" }))}>
            <LayoutDashboardIcon />
            {nav.desk}
          </CommandItem>
          {project === null ? null : (
            <CommandItem
              value={navSearch("requirements")}
              className={itemClass}
              onSelect={run(() =>
                void navigate({ to: "/p/$projectId/requirements", params: { projectId: project.id } }),
              )}
            >
              <KanbanSquareIcon />
              {nav.requirements}
            </CommandItem>
          )}
          {project === null ? null : (
            <CommandItem
              value={navSearch("rooms")}
              className={itemClass}
              onSelect={run(() =>
                void navigate({ to: "/p/$projectId/rooms", params: { projectId: project.id } }),
              )}
            >
              <MessageCircleIcon />
              {nav.rooms}
            </CommandItem>
          )}
          <CommandItem value={navSearch("sessions")} className={itemClass} onSelect={run(() => void navigate({ to: "/sessions" }))}>
            <MessagesSquareIcon />
            {nav.sessions}
          </CommandItem>
          {project === null ? null : (
            <CommandItem
              value={navSearch("overview")}
              className={itemClass}
              onSelect={run(() =>
                void navigate({ to: "/p/$projectId/overview", params: { projectId: project.id } }),
              )}
            >
              <ChartColumnIcon />
              {nav.overview}
            </CommandItem>
          )}
          <CommandItem value={navSearch("settings")} className={itemClass} onSelect={run(() => void navigate({ to: "/settings" }))}>
            <SettingsIcon />
            {nav.settings}
          </CommandItem>
        </CommandGroup>

        {projects.length > 1 ? (
          <CommandGroup heading={text.groups.switchProject} className={groupClass}>
            {projects
              .filter((item) => item.id !== project?.id && !item.isArchived)
              .map((item) => (
                <CommandItem
                  key={item.id}
                  value={`${searchText((m) => m.shell.commandPalette.groups.switchProject)} ${item.name}`}
                  className={itemClass}
                  onSelect={run(() => {
                    rememberProjectId(item.id);
                    void navigate({ to: "/p/$projectId/requirements", params: { projectId: item.id } });
                  })}
                >
                  <ProjectMark project={item} size={18} />
                  {item.name}
                </CommandItem>
              ))}
          </CommandGroup>
        ) : null}

        <CommandGroup heading={isPage ? mobileGroups.actions : text.groups.actions} className={groupClass}>
          {project === null ? null : (
            <CommandItem
              value={actionSearch("startProjectSession")}
              disabled={launcher.launching}
              className={itemClass}
              onSelect={run(() => void launcher.launch({ kind: "project", remoteProjectId: project.id }))}
            >
              <MessageSquarePlusIcon />
              {text.actions.startProjectSession}
            </CommandItem>
          )}
          <CommandItem
            value={actionSearch("newProject")}
            className={itemClass}
            onSelect={run(() => requestProjectAction("create"))}
          >
            <FolderPlusIcon />
            {text.actions.newProject}
          </CommandItem>
          <CommandItem
            value={actionSearch("lightTheme")}
            className={itemClass}
            onSelect={run(() => applyThemePreference("light"))}
          >
            <SunIcon />
            {text.actions.lightTheme}
          </CommandItem>
          <CommandItem
            value={actionSearch("darkTheme")}
            className={itemClass}
            onSelect={run(() => applyThemePreference("dark"))}
          >
            <MoonIcon />
            {text.actions.darkTheme}
          </CommandItem>
          <CommandItem
            value={actionSearch("systemTheme")}
            className={itemClass}
            onSelect={run(() => applyThemePreference("system"))}
          >
            <MonitorIcon />
            {text.actions.systemTheme}
          </CommandItem>
          {!isPage && onToggleSidebar !== undefined ? (
            <CommandItem value={actionSearch("toggleSidebar")} onSelect={run(onToggleSidebar)}>
              <PanelLeftIcon />
              {text.actions.toggleSidebar}
              <CommandShortcut>{keyLabel("mod")}\</CommandShortcut>
            </CommandItem>
          ) : null}
          {!isPage && canToggleSessionList ? (
            <CommandItem value={actionSearch("toggleSessionList")} onSelect={run(triggerSessionListToggle)}>
              <PanelLeftIcon />
              {text.actions.toggleSessionList}
              <CommandShortcut>{keyLabel("mod")}B</CommandShortcut>
            </CommandItem>
          ) : null}
          {/* 快捷键一览：手机档里只有窄窗口的电脑（有键盘、非触屏）才列出来。 */}
          {!isPage || !touch ? (
            <CommandItem value={actionSearch("shortcuts")} className={itemClass} onSelect={run(() => setShortcutsOpen(true))}>
              <KeyboardIcon />
              {text.actions.shortcuts}
              <CommandShortcut>?</CommandShortcut>
            </CommandItem>
          ) : null}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}
