import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { useTouchDevice } from "../app/touch.js";
import { useLayoutTier } from "./layout-tier.js";

/**
 * 长按手势（手机端适配技术设计 §2.3）：
 * 按住 500ms 触发，移动超过 8px 取消，触发时轻震 `navigator.vibrate?.(10)`。
 * 只在手机档或触屏设备上启用；电脑鼠标不绑定长按行为。
 */
export interface LongPressOptions {
  onLongPress(event: PointerEvent): void;
  delayMs?: number;
  moveThresholdPx?: number;
  disabled?: boolean;
}

export interface LongPressHandlers {
  onPointerDown(event: PointerEvent): void;
  onPointerMove(event: PointerEvent): void;
  onPointerUp(event: PointerEvent): void;
  onPointerCancel(event: PointerEvent): void;
  onContextMenu(event: MouseEvent): void;
}

const DEFAULT_DELAY_MS = 500;
const DEFAULT_MOVE_THRESHOLD_PX = 8;

export function useLongPress(options: LongPressOptions): LongPressHandlers {
  const tier = useLayoutTier();
  const touch = useTouchDevice();
  const enabled = options.disabled !== true && (tier === "phone" || touch);
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const moveThresholdPx = options.moveThresholdPx ?? DEFAULT_MOVE_THRESHOLD_PX;

  const callbackRef = useRef(options.onLongPress);
  callbackRef.current = options.onLongPress;

  const timerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const triggeredRef = useRef(false);

  const cancel = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startRef.current = null;
  };

  useEffect(() => cancel, []);

  return {
    onPointerDown(event) {
      if (!enabled) return;
      if (event.button !== 0 && event.pointerType === "mouse") return;
      cancel();
      triggeredRef.current = false;
      startRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        startRef.current = null;
        triggeredRef.current = true;
        try {
          navigator.vibrate?.(10);
        } catch {
          // 部分浏览器不支持或禁止震动时忽略。
        }
        callbackRef.current(event);
      }, delayMs);
    },
    onPointerMove(event) {
      const start = startRef.current;
      if (start === null || start.pointerId !== event.pointerId) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.hypot(dx, dy) > moveThresholdPx) {
        cancel();
      }
    },
    onPointerUp() {
      cancel();
    },
    onPointerCancel() {
      cancel();
    },
    onContextMenu(event) {
      if (enabled && triggeredRef.current) {
        event.preventDefault();
        triggeredRef.current = false;
      }
    },
  };
}
