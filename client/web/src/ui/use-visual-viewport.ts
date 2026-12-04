import { useSyncExternalStore } from "react";

/**
 * 视口与软键盘占用高度（手机端适配技术设计 §2.4）：
 * 监听 `window.visualViewport` 的 resize / scroll，将键盘占用高度写入根元素 `--keyboard-inset`，
 * 并提供 `useKeyboardOpen()` 供底部输入框、审批卡在键盘弹起时贴边或收起次要元素。
 */

/** 忽略 iOS Safari 底部地址栏收放（通常 40–80px），超过此高度才判为软键盘弹起。 */
export const KEYBOARD_OPEN_THRESHOLD = 120;

interface VisualViewportState {
  keyboardInset: number;
  keyboardOpen: boolean;
}

let state: VisualViewportState = { keyboardInset: 0, keyboardOpen: false };
const listeners = new Set<() => void>();
let detach: (() => void) | null = null;

function computeKeyboardInset(): number {
  if (typeof window === "undefined") return 0;
  const vv = window.visualViewport;
  if (!vv) return 0;
  return Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
}

function writeCssInset(inset: number): void {
  if (typeof document === "undefined") return;
  document.documentElement.style.setProperty("--keyboard-inset", `${String(inset)}px`);
}

function update(): void {
  const inset = computeKeyboardInset();
  writeCssInset(inset);
  const open = inset >= KEYBOARD_OPEN_THRESHOLD;
  if (state.keyboardInset === inset && state.keyboardOpen === open) return;
  state = { keyboardInset: inset, keyboardOpen: open };
  for (const listener of listeners) listener();
}

function ensureAttached(): void {
  if (detach !== null || typeof window === "undefined") return;
  const vv = window.visualViewport;
  const onChange = () => update();
  vv?.addEventListener("resize", onChange);
  vv?.addEventListener("scroll", onChange);
  window.addEventListener("resize", onChange);
  update();
  detach = () => {
    vv?.removeEventListener("resize", onChange);
    vv?.removeEventListener("scroll", onChange);
    window.removeEventListener("resize", onChange);
    detach = null;
    writeCssInset(0);
    state = { keyboardInset: 0, keyboardOpen: false };
  };
}

function subscribe(listener: () => void): () => void {
  ensureAttached();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) detach?.();
  };
}

const SERVER_SNAPSHOT: VisualViewportState = { keyboardInset: 0, keyboardOpen: false };

/** 挂载视口监听并返回当前键盘高度与展开态。 */
export function useVisualViewport(): VisualViewportState {
  return useSyncExternalStore(subscribe, () => state, () => SERVER_SNAPSHOT);
}

/** 软键盘当前是否处于弹起状态。 */
export function useKeyboardOpen(): boolean {
  return useVisualViewport().keyboardOpen;
}

/** 仅供测试复位。 */
export function resetVisualViewportForTest(): void {
  detach?.();
  listeners.clear();
  state = { keyboardInset: 0, keyboardOpen: false };
  writeCssInset(0);
}
