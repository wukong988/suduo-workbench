import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { useT } from "../../../i18n/provider.js";
import { navigateMobileBack } from "../../mobile-nav.js";
import { CommandSearchPanel } from "../CommandSearchPanel.js";
import { usePageChrome } from "./page-chrome.js";

/**
 * 手机端全屏全局搜索页 `/search`（手机端适配技术设计 §2.7，原型 04）：
 * 复用 CommandSearchPanel（variant="page"），展示需求、会话、讨论、跳转与命令。
 */
export function MobileSearchPage() {
  const t = useT();
  const navigate = useNavigate();
  const location = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      search: state.location.search as Record<string, unknown>,
      searchStr: state.location.searchStr,
    }),
  });
  const [query, setQuery] = useState("");

  usePageChrome({ hideTopBar: true, title: t.shell.mobile.searchTitle });

  const cancel = () => {
    navigateMobileBack({
      location,
      navigateTo: (href) => void navigate({ href }),
    });
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      data-testid="mobile-search-page"
    >
      <CommandSearchPanel
        variant="page"
        enabled
        query={query}
        onQueryChange={setQuery}
        onCancel={cancel}
        onDone={() => undefined}
      />
    </div>
  );
}
