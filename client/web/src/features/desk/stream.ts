import type { DeskStreamEvent } from "@suduo/client-contracts";
import { api } from "../../api/client.js";
import { probeLocalAuth } from "../../api/local-auth.js";
import { openVisibleEventSource, type VisibleEventSourceHandle } from "../../api/visible-event-source.js";

/**
 * 「进行中」看板的全局状态流（进行中看板与会话完成提醒 §4.1）：全应用一条连接，有人订阅时连上、没人时断开。
 *
 * 后台保持：本机服务是 HTTP/1.1，同源最多 6 条连接，所以别的推送流在页面后台 10 秒后都会断开（visible-event-source）。
 * 但提醒恰恰是窗口在后台时最需要——同一个浏览器里只让一个标签页（拿到 Web Lock 的那个）在后台保持连接，
 * 系统通知也只由它发（同一件事不会每个标签页各弹一次）。桌面应用只有一个窗口，它总能拿到。
 */
export const DESK_FRAME_TYPES = ["desk.snapshot", "desk.item", "desk.removed", "desk.alert", "attention.changed"] as const;

export type DeskStreamState = "connecting" | "live" | "broken";

type FrameListener = (frame: DeskStreamEvent) => void;
type StateListener = (state: DeskStreamState) => void;

const LOCK_NAME = "suduo.desk.background";

let handle: VisibleEventSourceHandle | null = null;
let state: DeskStreamState = "connecting";
let backgroundHolder = false;
let lockRequested = false;
let releaseLock: (() => void) | null = null;
let lockAbort: AbortController | null = null;
const frameListeners = new Set<FrameListener>();
const stateListeners = new Set<StateListener>();

function setState(next: DeskStreamState): void {
  if (state === next) return;
  state = next;
  for (const listener of stateListeners) listener(next);
}

/** 这个标签页是否负责后台保持连接与发系统通知。 */
export function isBackgroundHolder(): boolean {
  return backgroundHolder;
}

export function deskStreamState(): DeskStreamState {
  return state;
}

function requestBackgroundLock(): void {
  if (lockRequested) return;
  lockRequested = true;
  const locks = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks === undefined) {
    // 没有 Web Locks（很老的浏览器）：每个标签页都自己保持，最坏是多弹一次通知。
    backgroundHolder = true;
    return;
  }
  // 断开时撤回还在排队的请求（重挂、退出再登录），免得旧请求之后拿到锁、没人订阅也一直占着。
  const abort = new AbortController();
  lockAbort = abort;
  void locks
    .request(LOCK_NAME, { signal: abort.signal }, () => {
      if (frameListeners.size === 0) return undefined;
      backgroundHolder = true;
      // 只在已被后台暂停（没有连接）时才重连；正连着的不打断，免得丢掉这一瞬间的提醒。
      if (handle !== null && handle.current() === null) handle.reconnect();
      // 一直拿着，直到标签页关掉或没人订阅了。
      return new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
    })
    .catch(() => undefined);
}

function connect(): void {
  if (handle !== null || typeof EventSource === "undefined") return;
  requestBackgroundLock();
  setState("connecting");
  handle = openVisibleEventSource({
    url: () => api.deskEventsUrl(),
    keepInBackground: () => backgroundHolder,
    onConnect: (source) => {
      // 测试里的假 EventSource 可能只有 onmessage（同 requirements/realtime.ts）：没有具名事件就只能靠 30 秒轮询。
      if (typeof source.addEventListener !== "function") return;
      for (const type of DESK_FRAME_TYPES) {
        source.addEventListener(type, (event) => {
          let frame: DeskStreamEvent;
          try {
            frame = JSON.parse((event as MessageEvent<string>).data) as DeskStreamEvent;
          } catch {
            return;
          }
          setState("live");
          for (const listener of frameListeners) listener(frame);
        });
      }
      source.onerror = () => {
        setState("broken");
        // EventSource 拿不到状态码：问一次是不是本机口令失效了（ADR-0026）。
        void probeLocalAuth();
      };
    },
    onDisconnect: () => setState("broken"),
  });
}

function disconnectIfIdle(): void {
  if (frameListeners.size > 0) return;
  handle?.close();
  handle = null;
  releaseLock?.();
  releaseLock = null;
  lockAbort?.abort();
  lockAbort = null;
  backgroundHolder = false;
  lockRequested = false;
  setState("connecting");
}

/** 订阅帧；第一个订阅者连上，最后一个退订时断开。 */
export function subscribeDeskFrames(listener: FrameListener): () => void {
  frameListeners.add(listener);
  connect();
  return () => {
    frameListeners.delete(listener);
    disconnectIfIdle();
  };
}

export function subscribeDeskState(listener: StateListener): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}
