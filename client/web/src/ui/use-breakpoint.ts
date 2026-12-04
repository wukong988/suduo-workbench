import { useSyncExternalStore } from "react";

/** 订阅一个媒体查询的当前结果（没有 matchMedia 的环境视为不匹配）。 */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== "function") return () => undefined;
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => typeof window.matchMedia === "function" && window.matchMedia(query).matches,
    () => false,
  );
}

/** 会话页检查面板：宽于此并排，窄于此变成浮层（需求 §4.5）。 */
export const INSPECTOR_SIDE_BY_SIDE_QUERY = "(min-width: 1280px)";
