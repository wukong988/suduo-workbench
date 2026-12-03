import { useSyncExternalStore } from "react";

/** 触屏设备媒体查询：没有悬停能力且主指针为粗指针（手指）。 */
export const TOUCH_MEDIA_QUERY = "(hover: none) and (pointer: coarse)";

/**
 * 当前设备是不是触屏（例如 iPad / 手机，不接触控板）：
 * 基于 `(hover: none) and (pointer: coarse)`，与 CSS 的 `touch:` 变体口径一致。
 * 不做全局 context，用到的地方直接调。
 */
export function isTouchDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(TOUCH_MEDIA_QUERY).matches;
}

/** 响应式监听当前是否处于触屏模式（例如 iPad 外接 / 断开妙控键盘时媒体查询会变化）。 */
export function useTouchDevice(): boolean {
  return useSyncExternalStore(
    (listener) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
      const query = window.matchMedia(TOUCH_MEDIA_QUERY);
      if (typeof query.addEventListener === "function") {
        query.addEventListener("change", listener);
        return () => query.removeEventListener("change", listener);
      }
      return () => undefined;
    },
    isTouchDevice,
    () => false,
  );
}

/**
 * 聊天类多行输入框按回车时要不要发送：
 * - 电脑（鼠标）：Enter 或 ⌘/Ctrl+Enter 发送，Shift+Enter 换行；
 * - 触屏：只有 ⌘/Ctrl+Enter 发送（外接键盘用），单独 Enter 换行。
 * IME 组字态由调用方在之前拦掉。
 */
export function shouldSubmitOnEnter(
  event: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  touch = isTouchDevice(),
): boolean {
  if (event.key !== "Enter") return false;
  if (event.metaKey || event.ctrlKey) return true;
  return !touch && !event.shiftKey;
}
