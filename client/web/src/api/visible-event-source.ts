/**
 * 页面切到后台超过 10 秒后主动断开 EventSource，回到前台再重新建连。
 *
 * 原因：本机服务是 HTTP/1.1，浏览器对同一源最多 6 条并发连接；多开几个标签页时，
 * 后台页常驻 SSE 会把连接池占满，导致前台普通 HTTP 请求一直排队。
 * 隐藏不到 10 秒就切回时保留原连接，避免频繁切换标签页带来无谓重连。
 */

export const BACKGROUND_DISCONNECT_DELAY_MS = 10_000;

export interface VisibleEventSourceConnectContext {
  /** 是否是在曾经建过连接之后重新建立（例如从后台断开后恢复，或上层主动调用 reconnect）。 */
  reconnected: boolean;
  /** 判断本条 EventSource 是否仍是当前有效连接。 */
  isCurrent(): boolean;
}

export interface VisibleEventSourceOptions {
  /** 每次建立连接时取最新地址（如最新的 after 序号、最新界面语言）。 */
  url: string | (() => string);
  /** 每次新建底层 EventSource 时由调用方挂载监听；可返回清理函数。 */
  onConnect: (
    source: EventSource,
    context: VisibleEventSourceConnectContext,
  ) => void | (() => void);
  /** 页面隐藏超过阈值、底层连接被主动断开时触发。 */
  onDisconnect?: () => void;
  /** 隐藏多久后断开，默认 10 秒。 */
  hideDelayMs?: number;
  /**
   * 返回 true 时页面在后台也不断开（「进行中」看板的状态流：窗口在后台时才最需要提醒）。
   * 每次切到后台、到点断开前都会再问一次；由 false 变 true 时调用方 reconnect()。
   */
  keepInBackground?: () => boolean;
}

export interface VisibleEventSourceHandle {
  /** 永久关闭：取消定时器、摘除 visibilitychange 监听、关闭当前连接。 */
  close(): void;
  /** 仅断开当前底层连接但不永久停止（供上层在错误退避等待期间使用）。 */
  disconnectCurrent(): void;
  /** 若当前未永久关闭且未处于后台暂停态，立即按最新地址重建底层连接。 */
  reconnect(): void;
  /** 当前活跃的底层 EventSource；暂停或关闭时为 null。 */
  current(): EventSource | null;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function openVisibleEventSource(
  options: VisibleEventSourceOptions,
): VisibleEventSourceHandle {
  const hideDelayMs = options.hideDelayMs ?? BACKGROUND_DISCONNECT_DELAY_MS;
  let source: EventSource | null = null;
  let teardown: (() => void) | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let hasConnectedOnce = false;
  let paused = false;
  let closed = false;

  const clearHideTimer = () => {
    if (hideTimer !== null) {
      globalThis.clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const disconnectCurrent = () => {
    const prevTeardown = teardown;
    teardown = null;
    const prevSource = source;
    source = null;
    prevTeardown?.();
    prevSource?.close();
  };

  const connect = (reconnected: boolean) => {
    if (closed || paused || typeof EventSource === "undefined") {
      return;
    }
    disconnectCurrent();
    const resolvedUrl =
      typeof options.url === "function" ? options.url() : options.url;
    const next = new EventSource(resolvedUrl);
    source = next;
    hasConnectedOnce = true;
    const isCurrent = () => !closed && source === next;
    const cleanup = options.onConnect(next, { reconnected, isCurrent });
    if (closed || source !== next) {
      cleanup?.();
      if (source !== next) {
        next.close();
      }
      return;
    }
    teardown = cleanup ?? null;
  };

  const onVisibilityChange = () => {
    if (closed) {
      return;
    }
    if (isDocumentHidden()) {
      if (paused || hideTimer !== null || options.keepInBackground?.() === true) {
        return;
      }
      hideTimer = globalThis.setTimeout(() => {
        hideTimer = null;
        if (closed || !isDocumentHidden() || options.keepInBackground?.() === true) {
          return;
        }
        paused = true;
        disconnectCurrent();
        options.onDisconnect?.();
      }, hideDelayMs);
      return;
    }
    clearHideTimer();
    if (paused) {
      paused = false;
      connect(hasConnectedOnce);
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  if (isDocumentHidden() && options.keepInBackground?.() !== true) {
    paused = true;
  } else {
    connect(false);
  }

  return {
    close() {
      if (closed) {
        return;
      }
      closed = true;
      clearHideTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      disconnectCurrent();
    },
    disconnectCurrent,
    reconnect() {
      if (closed || (paused && options.keepInBackground?.() !== true)) {
        return;
      }
      paused = false;
      connect(hasConnectedOnce);
    },
    current() {
      return source;
    },
  };
}
