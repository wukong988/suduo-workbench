import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { Messages } from "../../../i18n/messages/index.js";
import { isSettingsSection, sectionMeta } from "../../../features/settings/sections.js";
import { sectionOf } from "../Sidebar.js";

/**
 * 手机顶栏页面登记机制（手机端适配技术设计 §2.2）：
 * 页面调用 `usePageChrome({ title, back, primaryAction, menu })` 向手机顶栏登记自己的标题与操作；
 * 电脑 / 平板档没有 `PageChromeProvider`，调用为空操作，不影响现有页面与单测。
 */

export interface PageChromeAction {
  label: string;
  icon?: ReactNode;
  onClick(): void;
  disabled?: boolean;
}

export interface PageChromeMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  variant?: "default" | "danger";
  disabled?: boolean;
  onSelect(): void;
}

export interface PageChrome {
  title?: string;
  subtitle?: string;
  /** `false` 强制一级页（☰）；`true` 按路由算返回；`string` 指定返回路径；函数为自定义返回。 */
  back?: boolean | string | (() => void);
  primaryAction?: PageChromeAction | ReactNode;
  menu?: PageChromeMenuItem[] | ReactNode;
  /** 为 true 时隐藏顶栏（如 `/search` 全屏搜索页自带顶部输入栏）。 */
  hideTopBar?: boolean;
}

export interface PageChromeStore {
  getSnapshot(): PageChrome | null;
  subscribe(listener: () => void): () => void;
  set(token: symbol, chrome: PageChrome | null): void;
  clear(token: symbol): void;
}

export function createPageChromeStore(): PageChromeStore {
  let owner: symbol | null = null;
  let current: PageChrome | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (token, chrome) => {
      owner = token;
      current = chrome;
      emit();
    },
    clear: (token) => {
      if (owner !== token) return;
      owner = null;
      current = null;
      emit();
    },
  };
}

const PageChromeContext = createContext<PageChromeStore | null>(null);

export function PageChromeProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => createPageChromeStore());
  return <PageChromeContext.Provider value={store}>{children}</PageChromeContext.Provider>;
}

/** 供手机顶栏读取当前页面登记的 chrome 配置。 */
export function useCurrentPageChrome(): PageChrome | null {
  const store = useContext(PageChromeContext);
  return useSyncExternalStore(
    (listener) => (store === null ? () => undefined : store.subscribe(listener)),
    () => (store === null ? null : store.getSnapshot()),
    () => null,
  );
}

/**
 * 页面向手机顶栏登记标题、返回、主操作与「⋯」菜单。
 * 卸载时自动清除；在非手机外壳（电脑 / 平板 / 独立组件测试）里调用时静默忽略。
 */
export function usePageChrome(chrome: PageChrome | null): void {
  const store = useContext(PageChromeContext);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) tokenRef.current = Symbol("page-chrome");

  useEffect(() => {
    if (store === null || tokenRef.current === null) return;
    store.set(tokenRef.current, chrome);
  }, [
    store,
    chrome?.title,
    chrome?.subtitle,
    chrome?.back,
    chrome?.primaryAction,
    chrome?.menu,
    chrome?.hideTopBar,
  ]);

  useEffect(() => {
    const token = tokenRef.current;
    return () => {
      if (store !== null && token !== null) store.clear(token);
    };
  }, [store]);
}

/** 页面尚未登记标题时，按当前路由给出默认标题。 */
export function defaultTitleForPath(pathname: string, t: Messages): string {
  if (pathname === "/search") return t.shell.mobile.searchTitle;
  if (pathname === "/attention") return t.shell.mobile.attention;
  const settingsMatch = /^\/settings\/([^/]+)/.exec(pathname);
  if (settingsMatch !== null && isSettingsSection(settingsMatch[1])) {
    return sectionMeta(settingsMatch[1], t).title;
  }
  const section = sectionOf(pathname);
  switch (section) {
    case "my":
      return t.shell.nav.myWork;
    case "requirements":
      return t.shell.nav.requirements;
    case "rooms":
      return t.shell.nav.rooms;
    case "sessions":
      return t.shell.nav.sessions;
    case "overview":
      return t.shell.nav.overview;
    case "settings":
      return t.shell.nav.settings;
    default:
      return "SuDuo";
  }
}
