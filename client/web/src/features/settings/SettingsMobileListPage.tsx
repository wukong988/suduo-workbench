import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, SearchIcon, XIcon } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { useT } from "../../i18n/provider.js";
import {
  searchEntryKey,
  searchSettings,
  sectionMeta,
  settingsSections,
  type SettingsBand,
  type SettingsSectionMeta,
} from "./sections.js";
import { useSectionAlerts } from "./SettingsPage.js";

/**
 * 手机端 `/settings` 分组列表页（手机端适配技术设计 §2.6，原型 22）：
 * 列出与电脑左侧导航完全相同的分组与顺序，顶部支持搜索设置；点击一项进入对应分组页。
 */
export function SettingsMobileListPage() {
  const t = useT();
  const text = t.settings.nav;
  const navigate = useNavigate();
  const alerts = useSectionAlerts();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  usePageChrome({ title: t.shell.nav.settings, back: false });

  const sections = useMemo(() => settingsSections(t), [t]);
  const groups = useMemo(() => {
    const result: { band: SettingsBand; items: SettingsSectionMeta[] }[] = [];
    for (const item of sections) {
      const last = result[result.length - 1];
      if (last !== undefined && last.band === item.band) {
        last.items.push(item);
      } else {
        result.push({ band: item.band, items: [item] });
      }
    }
    return result;
  }, [sections]);

  const results = useMemo(() => searchSettings(query, t), [query, t]);
  const searching = query.trim() !== "";

  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto bg-background px-4 pt-3 pb-[calc(var(--safe-bottom)+24px)]"
      data-testid="settings-mobile-list"
    >
      <div className="relative mb-4 flex items-center">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute left-3 size-4 text-subtle-foreground"
        />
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
          data-testid="settings-mobile-search"
          className={cn(
            "h-11 w-full min-w-0 rounded-md border border-input bg-card pr-10 pl-9 text-[16px] text-foreground outline-none",
            "placeholder:text-subtle-foreground focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary-soft",
            "[&::-webkit-search-cancel-button]:hidden",
          )}
        />
        {query === "" ? null : (
          <button
            type="button"
            aria-label={text.clearSearch}
            onClick={() => {
              setQuery("");
              searchRef.current?.focus();
            }}
            className="absolute right-0 inline-flex size-11 items-center justify-center rounded-sm text-subtle-foreground hover:text-foreground"
          >
            <XIcon className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {searching ? (
        results.length === 0 ? (
          <p className="m-0 py-8 text-center text-small text-subtle-foreground" role="status">
            {text.noResults}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="m-0 px-1 text-caption text-subtle-foreground" role="status">
              {text.resultCount(results.length)}
            </p>
            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
              {results.map((item) => {
                const Icon = sectionMeta(item.section, t).icon;
                const rowContent = (
                  <>
                    <Icon aria-hidden="true" className="size-4.5 shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-body text-foreground">{item.title}</span>
                      <span className="truncate text-caption text-subtle-foreground">{item.where}</span>
                    </span>
                    <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />
                  </>
                );
                const rowClass =
                  "flex min-h-12 w-full items-center gap-3 px-3.5 py-2 no-underline outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
                return item.agentId !== undefined ? (
                  <Link
                    key={searchEntryKey(item)}
                    to="/settings/agents/$agentId"
                    params={{ agentId: item.agentId }}
                    hash={item.anchor}
                    className={rowClass}
                  >
                    {rowContent}
                  </Link>
                ) : (
                  <Link
                    key={searchEntryKey(item)}
                    to="/settings/$section"
                    params={{ section: item.section }}
                    hash={item.anchor}
                    className={rowClass}
                  >
                    {rowContent}
                  </Link>
                );
              })}
            </div>
          </div>
        )
      ) : (
        <div className="flex flex-col gap-5">
          {groups.map((group) => (
            <section key={group.band} aria-label={t.settings.bands[group.band]} className="flex flex-col gap-1.5">
              <h2 className="m-0 px-1 text-caption font-medium text-subtle-foreground">
                {t.settings.bands[group.band]}
              </h2>
              <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const alert = alerts[item.id];
                  return (
                    <Link
                      key={item.id}
                      to="/settings/$section"
                      params={{ section: item.id }}
                      data-testid="settings-mobile-item"
                      data-section={item.id}
                      className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-body text-foreground no-underline outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <Icon aria-hidden="true" className="size-4.5 shrink-0 text-muted-foreground" />
                      <span className="flex-1 truncate font-medium">{item.title}</span>
                      {alert === undefined ? null : (
                        <>
                          <span
                            aria-hidden="true"
                            data-alert={alert}
                            className={cn(
                              "size-2 shrink-0 rounded-full",
                              alert === "danger" ? "bg-danger" : "bg-warning",
                            )}
                          />
                          <span className="sr-only">
                            {text.alertNote(alert === "danger" ? t.settings.status.fail : t.settings.status.warn)}
                          </span>
                        </>
                      )}
                      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />
                    </Link>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
