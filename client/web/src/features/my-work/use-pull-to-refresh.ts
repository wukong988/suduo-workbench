import { useCallback, useRef, useState, type RefObject, type TouchEvent } from "react";

export type PullToRefreshState = "idle" | "pulling" | "ready" | "refreshing";

const PULL_THRESHOLD = 56;
const MAX_PULL = 96;
const PULL_DAMPING = 0.6;
const REFRESHING_HEIGHT = 44;

/**
 * 手机端页面顶部下拉刷新手势（手机端适配技术设计第六节）：
 * - 仅在启用且滚动容器位于顶部（scrollTop <= 0）时跟踪单指下拉；
 * - 拉过阈值进入「松开刷新」，松手触发 `onRefresh` 并进入「刷新中」；
 * - 横向滑动或纵向已滚离顶部时不触发。
 */
export function usePullToRefresh({
  enabled,
  scrollRef,
  onRefresh,
}: {
  enabled: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  onRefresh: () => Promise<void>;
}) {
  const [state, setState] = useState<PullToRefreshState>("idle");
  const [pullDistance, setPullDistance] = useState(0);
  const stateRef = useRef<PullToRefreshState>("idle");
  const trackingRef = useRef(false);
  const startYRef = useRef(0);
  const startXRef = useRef(0);

  const reset = useCallback(() => {
    trackingRef.current = false;
    stateRef.current = "idle";
    setState("idle");
    setPullDistance(0);
  }, []);

  const onTouchStart = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      if (!enabled || stateRef.current === "refreshing") return;
      if (event.touches.length !== 1) return;
      if ((scrollRef.current?.scrollTop ?? 0) > 0) {
        trackingRef.current = false;
        return;
      }
      const touch = event.touches[0]!;
      trackingRef.current = true;
      startYRef.current = touch.clientY;
      startXRef.current = touch.clientX;
    },
    [enabled, scrollRef],
  );

  const onTouchMove = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      if (!enabled || !trackingRef.current || stateRef.current === "refreshing") return;
      if ((scrollRef.current?.scrollTop ?? 0) > 0) {
        reset();
        return;
      }
      const touch = event.touches[0];
      if (touch === undefined) return;
      const deltaY = touch.clientY - startYRef.current;
      const deltaX = Math.abs(touch.clientX - startXRef.current);
      if (deltaY <= 0 || (stateRef.current === "idle" && deltaX > deltaY)) {
        reset();
        return;
      }
      const distance = Math.min(MAX_PULL, Math.round(deltaY * PULL_DAMPING));
      const nextState: PullToRefreshState = distance >= PULL_THRESHOLD ? "ready" : "pulling";
      stateRef.current = nextState;
      setState(nextState);
      setPullDistance(distance);
    },
    [enabled, reset, scrollRef],
  );

  const finishTouch = useCallback(
    (allowTrigger: boolean) => {
      if (!trackingRef.current) return;
      trackingRef.current = false;
      if (!allowTrigger || stateRef.current !== "ready") {
        reset();
        return;
      }
      stateRef.current = "refreshing";
      setState("refreshing");
      setPullDistance(REFRESHING_HEIGHT);
      void onRefresh().finally(() => {
        stateRef.current = "idle";
        setState("idle");
        setPullDistance(0);
      });
    },
    [onRefresh, reset],
  );

  const onTouchEnd = useCallback(() => finishTouch(true), [finishTouch]);
  const onTouchCancel = useCallback(() => finishTouch(false), [finishTouch]);

  return {
    state,
    pullDistance,
    handlers: {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel,
    },
  };
}
