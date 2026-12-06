import { keepPreviousData, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
  useNavigate,
  useParams,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client.js";
import { RequirementDetailPage } from "../features/requirements/RequirementDetailPage.js";
import { validateRequirementsSearch } from "../features/requirements/RequirementsPage.js";
import { LarkDetailPage, validateLarkDetailSearch, type LarkDetailSearch } from "../features/lark/board/LarkDetailPage.js";
import { validateLarkBoardSearch } from "../features/lark/board/model.js";
import { RequirementsBoardRoute } from "../features/lark/board/RequirementsBoardRoute.js";
import { resetUploadQueues } from "../features/requirements/upload-queue.js";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MessageHost, showMessage } from "../ui/message.js";
import { MyWorkPage, validateMyWorkSearch } from "../features/my-work/MyWorkPage.js";
import { AttentionPage } from "../features/attention/AttentionPage.js";
import { DeskPage } from "../features/desk/DeskPage.js";
import { OverviewPage, validateOverviewSearch } from "../features/overview/OverviewPage.js";
import { RoomsPage, validateRoomsSearch, type RoomsSearch } from "../features/rooms/RoomsPage.js";
import { SessionsPage } from "../features/sessions/SessionsPage.js";
import { SIDE_PANEL_TABS, type SidePanelTab } from "../components/ChangesPanel.js";
import { sessionFilterParam, sessionSourceParam, type SessionFilter } from "../features/sessions/session-list.js";
import { TrialPage } from "../features/trials/TrialPage.js";
import { SettingsPage } from "../features/settings/SettingsPage.js";
import { SettingsMobileListPage } from "../features/settings/SettingsMobileListPage.js";
import {
  DEFAULT_SETTINGS_SECTION,
  isSettingsSection,
  MODEL_SERVICE_TARGET,
  readLastTarget,
  targetFromLegacyHash,
  type SettingsTarget,
} from "../features/settings/sections.js";
import { useLayoutTier } from "../ui/layout-tier.js";
import { BootFailure, BootSplash, RouteLoading } from "./pages/BootScreens.js";
import { LoginPage } from "./pages/LoginPage.js";
import { SetupPage, validateSetupSearch } from "./pages/SetupPage.js";
import { pickProject, readLastProjectId, rememberProjectId, useProjects } from "./project-context.js";
import { bindServiceWorkerNavigation } from "./push.js";
import { queryKeys, settingsQuery } from "./queries.js";
import { AppShell } from "./shell/AppShell.js";
import { MobileSearchPage } from "./shell/mobile/MobileSearchPage.js";
import { useT } from "../i18n/provider.js";

/**
 * 路由表（技术设计 §9.1）。URL 是项目上下文与筛选条件的唯一真相。
 * 旧路径（/requirements、/requirements/:id、/overview、/sessions?sessionId=、/）全部重定向到新路径。
 */

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** 从需求看板 / 列表打开的详情：关闭时回退即可回到原看板位置。 */
    fromList?: boolean;
  }
}

// ---------- 根：服务配置与登录拦截 ----------

function RootLayout() {
  const settings = useQuery(settingsQuery);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // 接收 Service Worker 点击推送通知后发来的站内跳转消息。
  useEffect(() => bindServiceWorkerNavigation((url) => void navigate({ href: url })), [navigate]);
  // 按「已完成」的地址判断：导航进行中 <Outlet> 渲染的仍是旧地址的页面，拿新地址判断会让旧页面
  // （如首页跳转）在未登录时挂上一帧，与登录跳转互相踩踏，来回跳转到更新深度超限（React #185）。
  const location = useRouterState({ select: (state) => state.resolvedLocation ?? state.location });
  const pathname = location.pathname;

  // 登录身份或服务地址变化（登录、过期、换人、换服务）时丢掉上一身份的缓存，避免把旧数据展示给新用户。
  const identity = useRef<string | undefined>(undefined);
  // 上一个真正登录过的身份：登录过期再由同一人登回时，不清空他进行中 / 失败待重试的上传。
  const signedIn = useRef<string | undefined>(undefined);
  const data = settings.data;
  const identityKey = data === undefined ? undefined : `${data.baseUrl ?? ""}|${data.session?.user.id ?? ""}`;
  useEffect(() => {
    if (identityKey === undefined || data === undefined) return;
    if (identity.current !== undefined && identity.current !== identityKey) {
      // reset 而不是 remove：正在显示的查询被删掉后不会自己重取，会一直停在加载中（首启向导登录后紧接着的「选择 AI Agent」
      // 就卡在这里，A3 实测）；reset 同样丢掉上一身份的数据，并让正在用的查询按新身份重取。
      void queryClient.resetQueries({ predicate: (query) => query.queryKey[0] !== queryKeys.settings[0] });
    }
    identity.current = identityKey;
    if (data.session !== null) {
      if (signedIn.current !== undefined && signedIn.current !== identityKey) resetUploadQueues();
      signedIn.current = identityKey;
    }
  }, [data, identityKey, queryClient]);

  let content;
  if (data === undefined) {
    // 只有首次读取失败才整页报错；后台刷新失败保留已有数据，由断线横幅提示。
    content = settings.isError ? (
      <BootFailure error={settings.error} onRetry={() => void settings.refetch()} />
    ) : (
      <BootSplash />
    );
  } else if (!data.configured && pathname !== "/setup") {
    content = <Navigate to="/setup" replace />;
  } else if (data.configured && data.session === null && pathname !== "/login" && pathname !== "/setup") {
    content = <Navigate to="/login" search={{ redirect: location.href }} replace />;
  } else if (data.session !== null && pathname === "/login") {
    const redirect = (location.search as { redirect?: string }).redirect;
    content = <Navigate to={redirect !== undefined && redirect.startsWith("/") ? redirect : "/my"} replace />;
  } else {
    content = <Outlet />;
  }
  return (
    <TooltipProvider delayDuration={300}>
      {content}
      <MessageHost pageFailure={false} />
    </TooltipProvider>
  );
}

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootLayout,
});

// ---------- 无外壳页面 ----------

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  validateSearch: validateSetupSearch,
  component: SetupPage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>): { redirect?: string } =>
    typeof search["redirect"] === "string" ? { redirect: search["redirect"] } : {},
  component: LoginPage,
});

// ---------- 外壳 ----------

const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "shell",
  component: AppShell,
});

function MyRoute() {
  return <MyWorkPage />;
}

const myRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/my",
  validateSearch: validateMyWorkSearch,
  component: MyRoute,
});

/** 「进行中」看板（进行中看板与会话完成提醒 §4.3）：跨项目的会话总览。 */
const deskRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/desk",
  component: DeskPage,
});

/** 手机端全屏全局搜索页（手机端适配技术设计 §2.7）。 */
const searchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/search",
  component: MobileSearchPage,
});

/** 「需要我」精简列表页（手机端适配技术设计第六节 / §7.3；手机顶栏铃铛进入，电脑上直接访问也可用）。 */
const attentionRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/attention",
  component: AttentionPage,
});

/** 根路径：旧版 /?sessionId= 深链接转到会话，其余落在「我的工作」。 */
function IndexRedirect() {
  const search = useSearch({ strict: false }) as { sessionId?: string };
  if (typeof search.sessionId === "string" && search.sessionId !== "") {
    return <Navigate to="/sessions/$sessionId" params={{ sessionId: search.sessionId }} replace />;
  }
  return <Navigate to="/my" replace />;
}

const indexRoute = createRoute({ getParentRoute: () => shellRoute, path: "/", component: IndexRedirect });

// ---------- 项目分区 /p/$projectId ----------

function ProjectLayout() {
  const { projectId } = useParams({ strict: false }) as { projectId: string };
  const projects = useProjects();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const found = projects.data?.some((project) => project.id === projectId) ?? false;
  // 缓存里找不到时先刷新一次再判定：可能是刚被别人新建的项目。
  const [recheckedFor, setRecheckedFor] = useState<string | null>(null);
  const refetch = projects.refetch;

  useEffect(() => {
    if (found) rememberProjectId(projectId);
  }, [found, projectId]);
  useEffect(() => {
    if (projects.data !== undefined && !found && recheckedFor !== projectId) {
      void refetch().finally(() => setRecheckedFor(projectId));
    }
  }, [found, projectId, projects.data, recheckedFor, refetch]);

  if (projects.isPending) return <RouteLoading />;
  if (projects.isError && projects.data === undefined) return <Outlet />;
  if (!found) {
    if (recheckedFor !== projectId) return <RouteLoading />;
    // 项目不存在或已无权访问：换到可用项目的同一分区，而不是空白页。
    const fallback = pickProject(projects.data ?? [], null);
    if (fallback === null) return <Navigate to="/my" replace />;
    const rest = pathname.replace(/^\/p\/[^/]+/, "");
    if (rest.startsWith("/overview")) return <Navigate to="/p/$projectId/overview" params={{ projectId: fallback.id }} replace />;
    // 讨论：房间 id 只在原项目里有意义，换项目后进它的项目默认房间。
    if (rest.startsWith("/rooms")) return <Navigate to="/p/$projectId/rooms" params={{ projectId: fallback.id }} replace />;
    return <Navigate to="/p/$projectId/requirements" params={{ projectId: fallback.id }} replace />;
  }
  return <Outlet />;
}

const projectRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/p/$projectId",
  component: ProjectLayout,
});

function ProjectIndexRedirect() {
  const { projectId } = useParams({ strict: false }) as { projectId: string };
  return <Navigate to="/p/$projectId/requirements" params={{ projectId }} replace />;
}

const projectIndexRoute = createRoute({ getParentRoute: () => projectRoute, path: "/", component: ProjectIndexRedirect });

function RequirementsRoute() {
  const { projectId } = useParams({ strict: false }) as { projectId: string };
  // 接了 Lark 看板的项目按看板来源选 SuDuo 看板或 Lark 看板（需求看板接入 Lark X3）。
  return <RequirementsBoardRoute key={projectId} projectId={projectId} />;
}

const requirementsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/requirements",
  validateSearch: (search: Record<string, unknown>) => ({ ...validateRequirementsSearch(search), ...validateLarkBoardSearch(search) }),
  component: RequirementsRoute,
});

function LarkRecordRoute() {
  const { projectId, recordId } = useParams({ strict: false }) as { projectId: string; recordId: string };
  const search = useSearch({ strict: false }) as LarkDetailSearch;
  return <LarkDetailPage key={`${projectId}/${recordId}`} projectId={projectId} recordId={recordId} search={search} />;
}

/** Lark 看板一行的详情（需求看板接入 Lark X3）：`$recordId` 是 Lark 的行 id。 */
const larkRecordRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/requirements/lark/$recordId",
  validateSearch: validateLarkDetailSearch,
  component: LarkRecordRoute,
});

function RequirementDetailRoute() {
  const { projectId, number } = useParams({ strict: false }) as { projectId: string; number: string };
  return <RequirementDetailPage key={`${projectId}/${number}`} projectId={projectId} numberRef={number} />;
}

/** `$number` 是需求编号；旧链接里的需求 id（UUID）同样可用，打开后换成编号地址。 */
const requirementDetailRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/requirements/$number",
  // 手机档描述全屏编辑页（手机端适配技术设计第四节）。
  validateSearch: (search: Record<string, unknown>): { edit?: "description" } =>
    search["edit"] === "description" ? { edit: "description" } : {},
  component: RequirementDetailRoute,
});

function OverviewRoute() {
  const { projectId } = useParams({ strict: false }) as { projectId: string };
  return <OverviewPage key={projectId} projectId={projectId} />;
}

const overviewRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/overview",
  validateSearch: validateOverviewSearch,
  component: OverviewRoute,
});

// ---------- 讨论（项目聊天房间） ----------

function RoomsRoute() {
  const { projectId, roomId } = useParams({ strict: false }) as { projectId: string; roomId?: string };
  const search = useSearch({ strict: false }) as RoomsSearch;
  return <RoomsPage key={projectId} projectId={projectId} roomId={roomId ?? null} search={search} />;
}

const roomsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/rooms",
  validateSearch: validateRoomsSearch,
  component: RoomsRoute,
});

const roomRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/rooms/$roomId",
  validateSearch: validateRoomsSearch,
  component: RoomsRoute,
});

// ---------- 旧项目路径重定向 ----------

function LegacyProjectRedirect({ section }: { section: "requirements" | "overview" }) {
  const projects = useProjects();
  const params = useParams({ strict: false }) as { requirementId?: string };
  const search = useSearch({ strict: false }) as { status?: string; remoteProjectId?: string };
  if (projects.isPending) return <RouteLoading />;
  const project = pickProject(projects.data ?? [], search.remoteProjectId ?? readLastProjectId());
  if (project === null) return <Navigate to="/my" replace />;
  if (section === "overview") {
    return <Navigate to="/p/$projectId/overview" params={{ projectId: project.id }} replace />;
  }
  if (params.requirementId !== undefined) {
    // 旧链接只有需求 id：先落到当前项目下，详情页读到需求后会换成它所在项目的编号地址。
    return (
      <Navigate
        to="/p/$projectId/requirements/$number"
        params={{ projectId: project.id, number: params.requirementId }}
        replace
      />
    );
  }
  return (
    <Navigate
      to="/p/$projectId/requirements"
      params={{ projectId: project.id }}
      search={validateRequirementsSearch(search)}
      replace
    />
  );
}

const legacyRequirementsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/requirements",
  component: () => <LegacyProjectRedirect section="requirements" />,
});

const legacyRequirementDetailRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/requirements/$requirementId",
  component: () => <LegacyProjectRedirect section="requirements" />,
});

const legacyOverviewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/overview",
  component: () => <LegacyProjectRedirect section="overview" />,
});

// ---------- 会话 ----------

type SessionsSearch = {
  sessionId?: string;
  remoteProjectId?: string;
  filter?: Exclude<SessionFilter, "all">;
  source?: "general" | "lark" | "suduo";
  /** 空闲执行成员空状态（主理会话成员栏 R5.6）。 */
  member?: string;
};

/** 手机档检查面板与文件查看写在 URL 里（手机端适配技术设计第三节）：`panel` 标签、`file` 路径、`fileView` 查看方式。 */
export type SessionInspectorSearch = {
  panel?: SidePanelTab;
  file?: string;
  fileView?: "diff" | "preview" | "patch";
};

function sessionInspectorSearch(search: Record<string, unknown>): SessionInspectorSearch {
  const panel = search["panel"];
  if (typeof panel !== "string" || !(SIDE_PANEL_TABS as readonly string[]).includes(panel)) return {};
  const file = typeof search["file"] === "string" && search["file"].trim() !== "" ? search["file"] : undefined;
  const fileView = search["fileView"];
  return {
    panel: panel as SidePanelTab,
    ...(file === undefined ? {} : { file }),
    ...(file !== undefined && (fileView === "diff" || fileView === "preview" || fileView === "patch") ? { fileView } : {}),
  };
}

/** 会话列表筛选与来源写在 URL 里（技术设计 §9.1；会话列表按来源分组与置顶 R1），可分享、可回退；「全部」不写。 */
function sessionFilterSearch(search: Record<string, unknown>): Pick<SessionsSearch, "filter" | "source"> {
  const filter = sessionFilterParam(search["filter"]);
  const source = sessionSourceParam(search["source"]);
  return {
    ...(filter === undefined ? {} : { filter }),
    ...(source === undefined ? {} : { source }),
  };
}

function SessionsRoute() {
  const params = useParams({ strict: false }) as { sessionId?: string };
  const search = useSearch({ strict: false }) as SessionsSearch;
  const navigate = useNavigate();
  const t = useT();
  const sessionId = params.sessionId ?? null;
  const session = useQuery({
    queryKey: queryKeys.session(sessionId ?? ""),
    queryFn: () => api.getSession(sessionId ?? ""),
    enabled: sessionId !== null,
    staleTime: 60_000,
    retry: false,
    // 切换会话时保留上一个会话，列表栏不卸载、搜索与筛选不丢。
    placeholderData: keepPreviousData,
  });
  const sessionMissing = sessionId !== null && session.isError;

  useEffect(() => {
    if (!sessionMissing) return;
    showMessage(t.setup.router.sessionMissing, "warning", { id: "session-missing" });
    void navigate({ to: "/sessions", replace: true });
  }, [navigate, sessionMissing, t]);

  const legacySessionId = sessionId === null && typeof search.sessionId === "string" && search.sessionId !== ""
    ? search.sessionId
    : null;
  useEffect(() => {
    if (typeof search.remoteProjectId === "string" && search.remoteProjectId !== "") {
      rememberProjectId(search.remoteProjectId);
    }
  }, [search.remoteProjectId]);

  // 旧深链接 /sessions?sessionId=&projectId=&remoteProjectId= → /sessions/$sessionId
  if (legacySessionId !== null) {
    return <Navigate to="/sessions/$sessionId" params={{ sessionId: legacySessionId }} replace />;
  }
  if (sessionId !== null && session.data === undefined && session.isPending) return <RouteLoading />;

  // 会话页跨项目：不依赖「当前项目」，直接按会话自己的项目打开。
  return <SessionsPage session={sessionId === null || sessionMissing ? null : (session.data ?? null)} />;
}

const sessionsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/sessions",
  validateSearch: (search: Record<string, unknown>): SessionsSearch => ({
    ...(typeof search["sessionId"] === "string" ? { sessionId: search["sessionId"] } : {}),
    ...(typeof search["remoteProjectId"] === "string" ? { remoteProjectId: search["remoteProjectId"] } : {}),
    ...sessionFilterSearch(search),
  }),
  component: SessionsRoute,
});

const sessionDetailRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/sessions/$sessionId",
  validateSearch: (search: Record<string, unknown>): Pick<SessionsSearch, "filter" | "source" | "member"> & SessionInspectorSearch => ({
    ...sessionFilterSearch(search),
    ...(typeof search["member"] === "string" && search["member"].trim() !== "" ? { member: search["member"] } : {}),
    ...sessionInspectorSearch(search),
  }),
  component: SessionsRoute,
});

// ---------- 并行试做（多 Agent 协作 S10） ----------

function TrialRoute() {
  const { trialId } = useParams({ strict: false }) as { trialId: string };
  return <TrialPage trialId={trialId} />;
}

const trialRoute = createRoute({ getParentRoute: () => shellRoute, path: "/trials/$trialId", component: TrialRoute });

// ---------- 设置 ----------

/**
 * 跳到设置里的一个位置（分组，或 AI Agent 下某家的详情页）。地址自带的行锚点优先；
 * 没带时用位置自己的锚点（原「模型服务」落到 Codex 详情页的「接入」一块）。
 */
function SettingsTargetRedirect({ target, hash }: { target: SettingsTarget; hash?: string }) {
  const row = hash === undefined || hash === "" ? target.anchor : hash;
  const anchor = row === undefined ? {} : { hash: row };
  if (target.agentId !== undefined) {
    return <Navigate to="/settings/agents/$agentId" params={{ agentId: target.agentId }} {...anchor} replace />;
  }
  return <Navigate to="/settings/$section" params={{ section: target.section }} {...anchor} replace />;
}

/** `/settings` 与旧版 `/settings#组`：手机档无锚点时显示分组列表页，电脑 / 平板档落到上次看的分组。 */
function SettingsIndexRedirect() {
  const phone = useLayoutTier() === "phone";
  // 取正在进入的地址（state.location）的锚点，只算一次：本组件首次渲染时 resolvedLocation 还是上一页，
  // 用它会在应用内跳转（从 /my 到 /settings#mcp）时丢掉锚点；下面的跳转发出后地址会变，所以只读首次。
  const hash = useRouterState({ select: (state) => state.location.hash });
  const [legacyTarget] = useState<SettingsTarget | null>(() => targetFromLegacyHash(hash));
  const [target] = useState<SettingsTarget>(
    () => targetFromLegacyHash(hash) ?? readLastTarget() ?? { section: DEFAULT_SETTINGS_SECTION },
  );
  if (phone && legacyTarget === null) {
    return <SettingsMobileListPage />;
  }
  return <SettingsTargetRedirect target={legacyTarget ?? target} />;
}

const settingsRoute = createRoute({ getParentRoute: () => shellRoute, path: "/settings", component: SettingsIndexRedirect });

function SettingsSectionRoute() {
  const { section } = useParams({ strict: false }) as { section: string };
  const hash = useRouterState({ select: (state) => state.location.hash });
  // 原「模型服务」分组（0.11 及以前的链接、书签）：现在在 AI Agent › Codex 里，行锚点照带，没带时落到「接入」一块（A1，需求 4.11）。
  if (section === "model") return <SettingsTargetRedirect target={MODEL_SERVICE_TARGET} hash={hash} />;
  if (!isSettingsSection(section)) {
    return <Navigate to="/settings/$section" params={{ section: DEFAULT_SETTINGS_SECTION }} replace />;
  }
  return <SettingsPage section={section} />;
}

const settingsSectionRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/settings/$section",
  component: SettingsSectionRoute,
});

/** AI Agent 下某家的详情页（A1）；不认识的 Agent 由详情页自己带回总览。 */
function SettingsAgentRoute() {
  const { agentId } = useParams({ strict: false }) as { agentId: string };
  return <SettingsPage section="agents" agentId={agentId} />;
}

const settingsAgentRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "/settings/agents/$agentId",
  component: SettingsAgentRoute,
});

// ---------- 组装 ----------

const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  shellRoute.addChildren([
    indexRoute,
    myRoute,
    deskRoute,
    searchRoute,
    attentionRoute,
    projectRoute.addChildren([projectIndexRoute, requirementsRoute, requirementDetailRoute, larkRecordRoute, overviewRoute, roomsRoute, roomRoute]),
    legacyRequirementsRoute,
    legacyRequirementDetailRoute,
    legacyOverviewRoute,
    sessionsRoute,
    sessionDetailRoute,
    trialRoute,
    settingsRoute,
    settingsSectionRoute,
    settingsAgentRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultNotFoundComponent: () => <Navigate to="/my" replace />,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
