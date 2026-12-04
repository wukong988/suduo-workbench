import { useSyncExternalStore } from "react";

/**
 * 统一的布局档位（手机端适配技术设计 §2.1）：
 * - `< 768px`：phone（手机形态）
 * - `768–1279px`：tablet（平板形态）
 * - `≥ 1280px`：desktop（电脑形态）
 *
 * 手机档的行为一律由此处触发；没有 matchMedia 的环境（SSR / 未 stub 的单测）回退到 desktop，
 * 保持既有电脑行为不变。
 */
export type LayoutTier = "phone" | "tablet" | "desktop";

export const PHONE_QUERY = "(max-width: 767px)";
export const DESKTOP_QUERY = "(min-width: 1280px)";

export function isPhone(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(PHONE_QUERY).matches;
}

export function getLayoutTier(): LayoutTier {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "desktop";
  if (window.matchMedia(PHONE_QUERY).matches) return "phone";
  if (window.matchMedia(DESKTOP_QUERY).matches) return "desktop";
  return "tablet";
}

function subscribeLayoutTier(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const phone = window.matchMedia(PHONE_QUERY);
  const desktop = window.matchMedia(DESKTOP_QUERY);
  const add = (list: MediaQueryList) => {
    if (typeof list.addEventListener === "function") list.addEventListener("change", listener);
  };
  const remove = (list: MediaQueryList) => {
    if (typeof list.removeEventListener === "function") list.removeEventListener("change", listener);
  };
  add(phone);
  add(desktop);
  return () => {
    remove(phone);
    remove(desktop);
  };
}

/** 响应式订阅当前布局档位，窗口或媒体查询跨越断点时自动更新。 */
export function useLayoutTier(): LayoutTier {
  return useSyncExternalStore(subscribeLayoutTier, getLayoutTier, () => "desktop");
}
