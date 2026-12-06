import {
  REMOTE_ACCESS_EVENTS_PATH,
  type RemoteAccessAction,
  type RemoteAccessActivity,
  type RemoteAccessState,
} from "@suduo/client-contracts";
import type { DesktopMessages } from "../i18n/index.js";

/** 点击远程操作通知后在主窗口打开的设置页路由。 */
export const REMOTE_ACCESS_SETTINGS_PATH = "/settings/remote-access";
/** 订阅断开或读不到口令时的重连间隔：1 秒、5 秒、15 秒，之后每 30 秒。 */
export const RECONNECT_DELAYS_MS = [1_000, 5_000, 15_000, 30_000] as const;
/** 订阅持续断开超过此时长后释放防休眠锁，避免服务已停却一直阻止系统休眠。 */
export const DISCONNECT_GRACE_MS = 60_000;

// 用 Record 列全：契约里加了新动作而这里没补，类型检查会报错（免得新动作的通知被静默丢掉）。
const KNOWN_ACTIONS: ReadonlySet<string> = new Set(
  Object.keys({
    pair_device: true,
    remove_device: true,
    enable: true,
    disable: true,
    login: true,
    create_tunnel: true,
    unbind: true,
    set_cloudflared_path: true,
    install_cloudflared: true,
    key_login: true,
    key_regenerate: true,
    key_set: true,
    key_enable: true,
    key_disable: true,
    key_unpause: true,
    key_login_paused: true,
  } satisfies Record<RemoteAccessAction, true>),
);

export interface SseFrame {
  event: string;
  data: string;
}

export interface PowerSaveBlockerLike {
  start(type: "prevent-app-suspension"): number;
  stop(id: number): void;
}

export interface NotificationLike {
  on(event: "click", listener: () => void): unknown;
  show(): void;
}

export interface NotificationFactory {
  isSupported(): boolean;
  create(options: { title: string; body: string }): NotificationLike;
}

export interface ScheduledTimer {
  cancel(): void;
}

export type TimerScheduler = (run: () => void, ms: number) => ScheduledTimer;

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
}

export type FetchLike = (
  input: string | URL,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export interface RemoteAccessWatcherDeps {
  /** 本机接口口令请求头（含 Authorization: Bearer）；服务刚起还没写口令时为空对象。 */
  authHeaders(): Record<string, string>;
  /** Electron powerSaveBlocker；只用 prevent-app-suspension，屏幕关闭与手动睡眠照常。 */
  powerSaveBlocker: PowerSaveBlockerLike;
  notifications: NotificationFactory;
  /** 按当前外壳语言取远程访问文案（语言可能在运行中切换）。 */
  text(): DesktopMessages["remoteAccess"];
  /** 点击通知后显示主窗口并打开 `/settings/remote-access`。 */
  openRemoteAccessSettings(): void;
  log(message: string): void;
  fetch?: FetchLike;
  schedule?: TimerScheduler;
}

/**
 * 远程访问事件流监视器（P5 桌面外壳）：
 * 订阅本机服务的 `/api/v1/remote-access/events` SSE：
 * - 隧道处于 connecting / connected 时阻止系统闲置休眠，其余状态或持续断开超过 60 秒时释放；
 * - 收到远程设备的管理操作（activity）时弹系统通知，点击后打开远程访问设置页。
 */
export class RemoteAccessWatcher {
  private baseUrl: string | null = null;
  private stopped = false;
  /** 每次切换 baseUrl 或 stop() 递增，用来丢弃旧连接上迟到的异步回调。 */
  private generation = 0;
  private activeAbort: AbortController | null = null;
  private reconnectTimer: ScheduledTimer | null = null;
  private reconnectAttempt = 0;
  private disconnectTimer: ScheduledTimer | null = null;
  private blockerId: number | null = null;

  constructor(private readonly deps: RemoteAccessWatcherDeps) {}

  /** 本机服务就绪或重启换端口时更新地址；传 null 断开当前订阅。 */
  setBaseUrl(baseUrl: string | null): void {
    if (this.stopped || this.baseUrl === baseUrl) return;
    this.baseUrl = baseUrl;
    this.generation += 1;
    this.cancelReconnectTimer();
    this.abortActiveRequest();
    this.reconnectAttempt = 0;
    // 切换期间若原本开着防休眠，开始 60 秒宽限计时；新连接就绪或收到关闭状态后会取消。
    this.ensureDisconnectTimer();
    if (baseUrl !== null) {
      void this.connect(baseUrl, this.generation);
    }
  }

  /** 应用退出时调用：断开连接、清掉计时器、立即释放防休眠锁，之后不再重连。 */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.baseUrl = null;
    this.generation += 1;
    this.cancelReconnectTimer();
    this.abortActiveRequest();
    this.stopPowerSaveBlocker();
  }

  private async connect(baseUrl: string, generation: number): Promise<void> {
    if (this.isStale(generation)) return;

    const auth = this.deps.authHeaders();
    if (!hasAuthorizationHeader(auth)) {
      this.scheduleReconnect(generation);
      return;
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    const url = new URL(REMOTE_ACCESS_EVENTS_PATH, baseUrl);
    const fetchFn = this.deps.fetch ?? defaultFetch;

    try {
      const response = await fetchFn(url, {
        headers: { ...auth, Accept: "text/event-stream" },
        signal: abort.signal,
      });
      if (this.isStale(generation)) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok || response.body === null) {
        void response.body?.cancel().catch(() => undefined);
        this.scheduleReconnect(generation);
        return;
      }

      // 连上事件流：重连退避清零，取消 60 秒断开宽限计时。
      this.reconnectAttempt = 0;
      this.clearDisconnectTimer();
      await this.readStream(response.body, abort.signal, generation);
    } catch (error) {
      if (this.isStale(generation) || abort.signal.aborted) return;
      this.deps.log(`remote access event stream failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
    }

    if (!this.isStale(generation) && !abort.signal.aborted) {
      this.scheduleReconnect(generation);
    }
  }

  private async readStream(
    stream: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    let buffer = "";
    try {
      while (!signal.aborted && !this.isStale(generation)) {
        const { done, value } = await reader.read();
        if (done || signal.aborted || this.isStale(generation)) break;
        if (value === undefined) continue;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
        buffer = this.consumeFrames(buffer, generation);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        await reader.cancel();
      } catch {
        // 流可能已经自然结束或被取消。
      }
      reader.releaseLock();
    }
  }

  private consumeFrames(buffer: string, generation: number): string {
    let rest = buffer;
    while (!this.isStale(generation)) {
      const boundary = rest.indexOf("\n\n");
      if (boundary < 0) break;
      const rawFrame = rest.slice(0, boundary);
      rest = rest.slice(boundary + 2);
      const frame = parseSseFrame(rawFrame);
      if (frame !== null) {
        this.handleFrame(frame);
      }
    }
    return rest;
  }

  private handleFrame(frame: SseFrame): void {
    if (frame.event === "state") {
      const state = parseStatePayload(frame.data);
      if (state === null) return;
      if (state.status === "connecting" || state.status === "connected") {
        this.startPowerSaveBlocker();
      } else {
        this.stopPowerSaveBlocker();
      }
      return;
    }
    if (frame.event === "activity") {
      const activity = parseActivityPayload(frame.data);
      if (activity === null) return;
      this.notifyActivity(activity);
    }
  }

  private startPowerSaveBlocker(): void {
    this.clearDisconnectTimer();
    if (this.blockerId !== null) return;
    this.blockerId = this.deps.powerSaveBlocker.start("prevent-app-suspension");
  }

  private stopPowerSaveBlocker(): void {
    this.clearDisconnectTimer();
    if (this.blockerId === null) return;
    const id = this.blockerId;
    this.blockerId = null;
    this.deps.powerSaveBlocker.stop(id);
  }

  private notifyActivity(activity: Pick<RemoteAccessActivity, "deviceName" | "action" | "detail">): void {
    if (!this.deps.notifications.isSupported()) return;
    const text = this.deps.text();
    const notification = this.deps.notifications.create({
      title: text.notificationTitle,
      body: formatRemoteAccessActivityBody(activity, text),
    });
    notification.on("click", () => this.deps.openRemoteAccessSettings());
    notification.show();
  }

  private scheduleReconnect(generation: number): void {
    if (this.isStale(generation) || this.baseUrl === null) return;
    this.ensureDisconnectTimer();
    this.cancelReconnectTimer();
    const delayMs = nextWatcherReconnectDelay(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    const targetUrl = this.baseUrl;
    this.reconnectTimer = this.schedule(() => {
      this.reconnectTimer = null;
      void this.connect(targetUrl, generation);
    }, delayMs);
  }

  private ensureDisconnectTimer(): void {
    if (this.blockerId === null || this.disconnectTimer !== null) return;
    this.disconnectTimer = this.schedule(() => {
      this.disconnectTimer = null;
      this.stopPowerSaveBlocker();
    }, DISCONNECT_GRACE_MS);
  }

  private clearDisconnectTimer(): void {
    this.disconnectTimer?.cancel();
    this.disconnectTimer = null;
  }

  private cancelReconnectTimer(): void {
    this.reconnectTimer?.cancel();
    this.reconnectTimer = null;
  }

  private abortActiveRequest(): void {
    const abort = this.activeAbort;
    this.activeAbort = null;
    abort?.abort();
  }

  private isStale(generation: number): boolean {
    return this.stopped || this.generation !== generation;
  }

  private schedule(run: () => void, ms: number): ScheduledTimer {
    return (this.deps.schedule ?? defaultSchedule)(run, ms);
  }
}

/** 第 attempt 次重试（从 0 开始）的等待毫秒数：1s → 5s → 15s → 30s → 30s… */
export function nextWatcherReconnectDelay(attempt: number): number {
  const index = Math.min(Math.max(0, attempt), RECONNECT_DELAYS_MS.length - 1);
  return RECONNECT_DELAYS_MS[index] ?? 30_000;
}

/** 解析单个 SSE 帧（已按 `\n\n` 切开）；心跳注释行和无 data 帧返回 null。 */
export function parseSseFrame(rawFrame: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of rawFrame.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

/** 把远程操作事件拼成通知正文（detail 为空或全空白时不带）。 */
export function formatRemoteAccessActivityBody(
  activity: Pick<RemoteAccessActivity, "deviceName" | "action" | "detail">,
  text: DesktopMessages["remoteAccess"],
): string {
  const detail = activity.detail !== null && activity.detail.trim() !== "" ? activity.detail.trim() : null;
  return text.actions[activity.action](activity.deviceName, detail);
}

function parseStatePayload(raw: string): Pick<RemoteAccessState, "status"> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const status = (parsed as { status?: unknown }).status;
    if (typeof status !== "string") return null;
    return { status: status as RemoteAccessState["status"] };
  } catch {
    return null;
  }
}

function parseActivityPayload(raw: string): Pick<RemoteAccessActivity, "deviceName" | "action" | "detail"> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const deviceName = record["deviceName"];
    const action = record["action"];
    const detail = record["detail"];
    if (typeof deviceName !== "string" || typeof action !== "string" || !KNOWN_ACTIONS.has(action)) {
      return null;
    }
    if (detail !== null && detail !== undefined && typeof detail !== "string") {
      return null;
    }
    return {
      deviceName,
      action: action as RemoteAccessAction,
      detail: detail ?? null,
    };
  } catch {
    return null;
  }
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() === "authorization" && value.trim() !== "",
  );
}

function defaultFetch(
  input: string | URL,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<FetchResponseLike> {
  return fetch(input, init);
}

function defaultSchedule(run: () => void, ms: number): ScheduledTimer {
  const timer = setTimeout(run, ms);
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
}
