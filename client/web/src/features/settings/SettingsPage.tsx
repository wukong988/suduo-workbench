import { useQuery } from "@tanstack/react-query";
import { Link, useBlocker, useNavigate, useRouterState } from "@tanstack/react-router";
import { SearchIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { settingsQuery } from "../../app/queries.js";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { useCarried, useCarrySource, useLossCheck, useT } from "../../i18n/provider.js";
import { knownAgentName } from "../agents/known-agents.js";
import { SettingsFrameContext, type SettingsFrameValue } from "./components/frame.js";
import { useNotifyState } from "./notify-preference.js";
import { larkAlert, larkConnectionQuery } from "../lark/connection.js";
import { mcpServersQuery, workspaceMappingsQuery } from "./queries.js";
import {
  rememberSection,
  searchEntryKey,
  searchSettings,
  sectionMeta,
  settingAnchorId,
  settingsSections,
  type SettingsSearchItem,
  type SettingsSectionId,
} from "./sections.js";
import { AboutSection } from "./sections/AboutSection.js";
import { AccountSection } from "./sections/AccountSection.js";
import { AgentDetail } from "./sections/agents/AgentDetail.js";
import { AgentsOverview } from "./sections/agents/AgentsOverview.js";
import { DesktopSection } from "./sections/DesktopSection.js";
import { AppearanceSection } from "./sections/AppearanceSection.js";
import { CapabilitiesSection } from "./sections/capabilities/CapabilitiesSection.js";
import { DiagnosticsSection, useCodexAccessAlert } from "./sections/DiagnosticsSection.js";
import { ExecutionSection } from "./sections/ExecutionSection.js";
import { LarkSection } from "./sections/LarkSection.js";
import { McpSection, troubledMcpServers } from "./sections/McpSection.js";
import { NotificationsSection } from "./sections/NotificationsSection.js";
import { ProxySection } from "./sections/ProxySection.js";
import { RemoteAccessSection } from "./sections/RemoteAccessSection.js";
import { ServiceSection } from "./sections/ServiceSection.js";
import { SkillsSection } from "./sections/SkillsSection.js";
import { WorkspaceSection } from "./sections/WorkspaceSection.js";

/**
 * 设置页（需求 §4.7，技术设计 §4.2 SettingsLayout）：左侧分组导航（图标、异常红点、搜索）｜ 内容（最宽 760）。
 * 分组即路由 `/settings/$section`；AI Agent 下每家的详情页是 `/settings/agents/$agentId`（导航上落在「AI Agent」，A1）。
 * 搜索结果带行锚点（`#theme`），跳过去后高亮那一行。
 * 表单分组有未保存的更改时，离开分组或页面前提醒（放弃 / 继续编辑）；关闭标签页时交给浏览器提醒。
 */
export function SettingsPage({ section, agentId }: { section: SettingsSectionId; agentId?: string }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.settings.unsaved;
  const pageTitle = agentId === undefined ? sectionMeta(section, t).title : (knownAgentName(agentId) ?? agentId);
  usePageChrome({ title: pageTitle });
  const [host, setHost] = useState<HTMLElement | null>(null);
  const dirty = useRef(new Map<string, string>());
  const [, setDirtyVersion] = useState(0);
  const markDirty = useCallback((id: string, title: string | null) => {
    const map = dirty.current;
    if ((map.get(id) ?? null) === title) return;
    if (title === null) map.delete(id);
    else map.set(id, title);
    setDirtyVersion((version) => version + 1);
  }, []);
  const frame = useMemo<SettingsFrameValue>(() => ({ saveBarHost: host, markDirty }), [host, markDirty]);
  // 还没保存的更改带不过语言切换的重建：设置里切换语言先确认，别的标签页切换时等这里存了或放弃了再切。
  useLossCheck(() => dirty.current.size > 0);

  const blocker = useBlocker({
    // 登录失效或换了需求服务时由外壳带去登录页，这一跳不能被拦下。
    shouldBlockFn: ({ current, next }) =>
      dirty.current.size > 0 && current.pathname !== next.pathname && next.pathname !== "/login",
    enableBeforeUnload: () => dirty.current.size > 0,
    withResolver: true,
  });

  useEffect(() => rememberSection(section), [section]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const hash = useRouterState({ select: (state) => state.location.hash });
  // 语言切换重建后回到重建前看的位置：不回顶部，也不再把搜索跳过来的那一行闪一次（i18n/carry.ts）。
  // 只认重建时所在的分组与锚点；之后换了分组或锚点就照常处理。
  const carriedScroll = useCarried<{ section: SettingsSectionId; hash: string; top: number }>("settings-scroll");
  useCarrySource("settings-scroll", () => ({ section, hash, top: scrollRef.current?.scrollTop ?? 0 }));
  const restoreScroll = useRef(carriedScroll);
  useEffect(() => {
    const restore = restoreScroll.current;
    if (restore !== undefined && restore.section === section && restore.hash === hash) {
      if (scrollRef.current !== null) scrollRef.current.scrollTop = restore.top;
      return;
    }
    restoreScroll.current = undefined;
    if (hash === "") {
      scrollRef.current?.scrollTo?.({ top: 0 });
      return;
    }
    return flashRow(hash);
  }, [agentId, hash, section]);

  const dirtyTitles = [...dirty.current.values()];
  return (
    <SettingsFrameContext.Provider value={frame}>
      <div className="flex min-h-0 min-w-0 flex-1 max-md:bg-background" data-testid="settings-page">
        {phone ? null : <SettingsNav section={section} />}
        <div className="relative flex min-w-0 flex-1 flex-col">
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
            <div
              key={agentId === undefined ? section : `${section}/${agentId}`}
              className="@container max-w-[760px] px-10 pt-7 pb-32 max-md:max-w-none max-md:px-4 max-md:pt-3 max-md:pb-[calc(var(--safe-bottom)+96px)] animate-in fade-in-0"
            >
              <SectionView section={section} agentId={agentId} />
            </div>
          </div>
          <div
            ref={setHost}
            data-testid="settings-save-bar-host"
            className="pointer-events-none absolute right-10 bottom-5 left-10 max-w-[680px] max-md:fixed max-md:inset-x-0 max-md:bottom-[var(--keyboard-inset,0px)] max-md:z-40 max-md:max-w-none"
          />
        </div>
      </div>

      <AdaptiveDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
      >
        <AdaptiveDialogContent
          size="sm"
          showCloseButton={false}
          data-testid="settings-unsaved-dialog"
          onCloseAutoFocus={(event) => {
            // 继续编辑：焦点落在保存条的「保存」上，改完直接保存。
            const save = host?.querySelector<HTMLButtonElement>('[data-testid="settings-save"]');
            if (save !== null && save !== undefined) {
              event.preventDefault();
              save.focus();
            }
          }}
        >
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>{text.title}</AdaptiveDialogTitle>
            <AdaptiveDialogDescription>{text.description(dirtyTitles)}</AdaptiveDialogDescription>
          </AdaptiveDialogHeader>
          <AdaptiveDialogFooter className="max-md:flex-col-reverse max-md:items-stretch">
            <Button type="button" autoFocus className="max-md:min-h-11" onClick={() => blocker.reset?.()}>
              {text.keepEditing}
            </Button>
            <Button type="button" variant="danger" className="max-md:min-h-11" onClick={() => blocker.proceed?.()}>
              {text.discard}
            </Button>
          </AdaptiveDialogFooter>
        </AdaptiveDialogContent>
      </AdaptiveDialog>
    </SettingsFrameContext.Provider>
  );
}

function SectionView({ section, agentId }: { section: SettingsSectionId; agentId: string | undefined }) {
  switch (section) {
    case "appearance":
      return <AppearanceSection />;
    case "notifications":
      return <NotificationsSection />;
    case "account":
      return <AccountSection />;
    case "service":
      return <ServiceSection />;
    case "workspace":
      return <WorkspaceSection />;
    case "agents":
      return agentId === undefined ? <AgentsOverview /> : <AgentDetail agentId={agentId} />;
    case "execution":
      return <ExecutionSection />;
    case "capabilities":
      return <CapabilitiesSection />;
    case "lark":
      return <LarkSection />;
    case "skills":
      return <SkillsSection />;
    case "mcp":
      return <McpSection />;
    case "proxy":
      return <ProxySection />;
    case "remote-access":
      return <RemoteAccessSection />;
    case "desktop":
      return <DesktopSection />;
    case "diagnostics":
      return <DiagnosticsSection />;
    case "about":
      return <AboutSection />;
  }
}

/** 带锚点进来（搜索结果、修复入口）时滚到那一行（块）并高亮一下；分组内容可能还在加载，稍等它出现。 */
function flashRow(anchor: string): () => void {
  let tries = 0;
  let timer = 0;
  let cleanup = 0;
  const attempt = () => {
    // 这一行眼下不显示时（如 Agent「接入」里没选到的那种方式下的行），落到替它的那一行（data-setting-aliases）。
    const row =
      document.getElementById(settingAnchorId(anchor)) ??
      (/^[\w-]+$/.test(anchor) ? document.querySelector<HTMLElement>(`[data-setting-aliases~="${anchor}"]`) : null);
    if (row === null) {
      if (tries++ < 30) timer = window.setTimeout(attempt, 100);
      return;
    }
    // 一行滚到中间；一整块（如 Codex 的「接入」）从块标题开始显示。
    row.scrollIntoView?.({ block: row.hasAttribute("data-setting-row") ? "center" : "start" });
    row.dataset["flash"] = "false";
    void row.offsetWidth;
    row.dataset["flash"] = "true";
    const focusable = row.querySelector<HTMLElement>("input, button, [role=radio], [role=switch], textarea");
    focusable?.focus({ preventScroll: true });
    cleanup = window.setTimeout(() => {
      row.dataset["flash"] = "false";
    }, 2_000);
  };
  attempt();
  return () => {
    window.clearTimeout(timer);
    window.clearTimeout(cleanup);
  };
}

type Alert = "danger" | "warning";

/**
 * 分组导航上的异常红点：和各分组共用同一份查询缓存（进分组零等待）。
 * 打开设置页任意分组都会读这几项（模型配置与清单、代码目录复验、MCP 列表、Lark 连接状态）；都是只读请求，缓存期内不重复发。
 */
export function useSectionAlerts(): Partial<Record<SettingsSectionId, Alert>> {
  const settings = useQuery(settingsQuery).data;
  const mappings = useQuery(workspaceMappingsQuery);
  const codexAccess = useCodexAccessAlert();
  const mcp = useQuery(mcpServersQuery);
  const notify = useNotifyState();
  const lark = useQuery(larkConnectionQuery);

  const alerts: Partial<Record<SettingsSectionId, Alert>> = {};
  if (settings !== undefined && !settings.configured) alerts.service = "danger";
  if (mappings.data?.some((item) => item.verification !== undefined && !item.verification.available) === true) {
    alerts.workspace = "danger";
  }
  // 「模型服务」只管 Codex，在 AI Agent › Codex 里：提示点亮在「AI Agent」上，总览里 Codex 一行给同一判定的提示（codexAccessAlert）。
  if (codexAccess !== null) alerts.agents = codexAccess.tone;
  const troubled = troubledMcpServers(mcp.data?.items ?? []);
  if (troubled.length > 0) {
    alerts.mcp = troubled.some((item) => item.status.startupState === "failed") ? "danger" : "warning";
  }
  if (notify.enabled && notify.permission === "denied") alerts.notifications = "warning";
  // Lark：需要重新登录、缺少权限、应用有问题时提醒；未设置应用不提醒（需求 11.2 提醒规则）。
  const larkTone = larkAlert(lark.data);
  if (larkTone !== null) alerts.lark = larkTone;
  return alerts;
}

function SettingsNav({ section }: { section: SettingsSectionId }) {
  const t = useT();
  const text = t.settings.nav;
  const navigate = useNavigate();
  const alerts = useSectionAlerts();
  // 搜索框里的字带过语言切换的重建（i18n/carry.ts）：搜「语言」找到这一行、切换后搜索结果还在。
  const carriedQuery = useCarried<string>("settings-search");
  const [query, setQuery] = useState(carriedQuery ?? "");
  useCarrySource("settings-search", () => query);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const results = useMemo(() => searchSettings(query, t), [query, t]);
  const searching = query.trim() !== "";

  // 「/」聚焦设置搜索（输入时不抢）。
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"][data-state="open"]') !== null) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  /** ↑↓ / Home / End 在分组（或搜索结果）之间移动焦点。 */
  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const links = [...(listRef.current?.querySelectorAll<HTMLAnchorElement>("a[data-settings-nav]") ?? [])];
    const index = links.indexOf(document.activeElement as HTMLAnchorElement);
    let next: number | null = null;
    if (event.key === "ArrowDown") next = index < 0 ? 0 : Math.min(links.length - 1, index + 1);
    if (event.key === "ArrowUp") next = index <= 0 ? (searching ? -1 : 0) : index - 1;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = links.length - 1;
    if (next === null) return;
    event.preventDefault();
    if (next < 0) searchRef.current?.focus();
    else links[next]?.focus();
  };

  let band = "";
  return (
    <nav
      aria-label={text.label}
      className="flex w-[232px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border px-2.5 py-3.5"
    >
      <h1 className="m-0 mb-2.5 ml-2 text-section font-semibold text-foreground">{text.title}</h1>
      <div className="relative mb-2.5 flex items-center">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground" />
        <input
          ref={searchRef}
          type="search"
          aria-label={text.searchLabel}
          placeholder={text.searchPlaceholder}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query !== "") {
              event.preventDefault();
              setQuery("");
            }
            if (event.key === "ArrowDown") {
              event.preventDefault();
              listRef.current?.querySelector<HTMLAnchorElement>("a[data-settings-nav]")?.focus();
            }
            if (event.key === "Enter" && results[0] !== undefined) {
              event.preventDefault();
              const first = results[0];
              if (first.agentId === undefined) {
                void navigate({ to: "/settings/$section", params: { section: first.section }, hash: first.anchor });
              } else {
                void navigate({ to: "/settings/agents/$agentId", params: { agentId: first.agentId }, hash: first.anchor });
              }
            }
          }}
          className={cn(
            "h-[30px] w-full min-w-0 rounded-sm border border-input bg-card pr-7 pl-8 text-small text-foreground outline-none touch:text-[16px]",
            "placeholder:text-subtle-foreground focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary-soft",
            "[&::-webkit-search-cancel-button]:hidden",
          )}
        />
        {query === "" ? (
          <Kbd className="pointer-events-none absolute right-2">/</Kbd>
        ) : (
          <button
            type="button"
            aria-label={text.clearSearch}
            className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-xs text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              setQuery("");
              searchRef.current?.focus();
            }}
          >
            <XIcon className="size-3.5" />
          </button>
        )}
      </div>

      <div ref={listRef} className="flex flex-col gap-0.5" onKeyDown={onListKeyDown}>
        {searching ? (
          results.length === 0 ? (
            <p className="m-0 px-2.5 py-2 text-small text-subtle-foreground" role="status">
              {text.noResults}
            </p>
          ) : (
            <>
              <p className="m-0 px-2.5 pt-1 pb-1 text-caption text-subtle-foreground" role="status">
                {text.resultCount(results.length)}
              </p>
              {results.map((item) => (
                <SearchResultLink key={searchEntryKey(item)} item={item} />
              ))}
            </>
          )
        ) : (
          settingsSections(t).map((item) => {
            const Icon = item.icon;
            const showBand = item.band !== band;
            band = item.band;
            const alert = alerts[item.id];
            const active = item.id === section;
            return (
              <div key={item.id} className="flex flex-col">
                {showBand ? <span className="px-2.5 pt-3 pb-1 text-caption text-subtle-foreground first:pt-1">{t.settings.bands[item.band]}</span> : null}
                <Link
                  to="/settings/$section"
                  params={{ section: item.id }}
                  aria-current={active ? "page" : undefined}
                  data-settings-nav=""
                  data-testid={`settings-nav-${item.id}`}
                  className={navItemClass(active)}
                >
                  <Icon aria-hidden="true" />
                  <span className="flex-1 truncate">{item.title}</span>
                  {alert === undefined ? null : (
                    <>
                      <span
                        aria-hidden="true"
                        data-alert={alert}
                        className={cn("size-1.5 shrink-0 rounded-full", alert === "danger" ? "bg-danger" : "bg-warning")}
                      />
                      <span className="sr-only">{text.alertNote(alert === "danger" ? t.settings.status.fail : t.settings.status.warn)}</span>
                    </>
                  )}
                </Link>
              </div>
            );
          })
        )}
      </div>
    </nav>
  );
}

/** 一条搜索结果：分组里的行去 `/settings/$section`，Agent 详情页上的行去 `/settings/agents/$agentId`。 */
function SearchResultLink({ item }: { item: SettingsSearchItem }) {
  const t = useT();
  const Icon = sectionMeta(item.section, t).icon;
  const content = (
    <>
      <Icon aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col py-1 leading-4">
        <span className="truncate text-foreground" title={item.title}>{item.title}</span>
        <span className="truncate text-caption font-normal text-subtle-foreground">{item.where}</span>
      </span>
    </>
  );
  if (item.agentId !== undefined) {
    return (
      <Link to="/settings/agents/$agentId" params={{ agentId: item.agentId }} hash={item.anchor} data-settings-nav="" className={navItemClass(false)}>
        {content}
      </Link>
    );
  }
  return (
    <Link to="/settings/$section" params={{ section: item.section }} hash={item.anchor} data-settings-nav="" className={navItemClass(false)}>
      {content}
    </Link>
  );
}

function navItemClass(active: boolean): string {
  return cn(
    "flex min-h-8 w-full items-center gap-2.5 rounded-sm px-2.5 text-small no-underline outline-none transition-colors",
    "focus-visible:ring-2 focus-visible:ring-ring [&>svg]:size-4 [&>svg]:shrink-0",
    active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
  );
}
