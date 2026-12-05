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

  // 电脑上命令面板执行完任何命令都会关掉。这里跳转类命令自己离开了 /search；
  // 换主题、新建项目这类原地命令执行完还停在这里时，回到进搜索前的页面（手机端对等修复 F6）。
  const done = () => {
    window.setTimeout(() => {
      if (window.location.pathname === "/search") cancel();
    }, 0);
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
        onDone={done}
      />
    </div>
  );
}
