import { describe, expect, it } from "vitest";
import type { RemoteAccessAction, RemoteAccessActivity, RemoteAccessState } from "@suduo/client-contracts";
import { desktopMessages, type DesktopLocale } from "../src/i18n/index.js";
import {
  DISCONNECT_GRACE_MS,
  RECONNECT_DELAYS_MS,
  RemoteAccessWatcher,
  formatRemoteAccessActivityBody,
  nextWatcherReconnectDelay,
  parseSseFrame,
  type FetchLike,
  type FetchResponseLike,
  type NotificationLike,
  type ScheduledTimer,
} from "../src/main/remote-access-watcher.js";

/** 远程访问 P5（桌面外壳）：防闲置休眠、远程操作通知、SSE 帧解析与重连退避。 */

interface ControllableStream {
  stream: ReadableStream<Uint8Array>;
  push(text: string): void;
  pushBytes(bytes: Uint8Array): void;
  close(): void;
  error(err: unknown): void;
}

function createControllableStream(): ControllableStream {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    stream,
    push(text: string) {
      controller?.enqueue(encoder.encode(text));
    },
    pushBytes(bytes: Uint8Array) {
      controller?.enqueue(bytes);
    },
    close() {
      try {
        controller?.close();
      } catch {
        // 已关闭或已取消。
      }
    },
    error(err: unknown) {
      try {
        controller?.error(err);
      } catch {
        // 已关闭或已取消。
      }
    },
  };
}

interface FakeTimerEntry {
  id: number;
  at: number;
  ms: number;
  run: () => void;
  cancelled: boolean;
  fired: boolean;
}

class FakeClock {
  now = 0;
  private nextId = 1;
  readonly entries: FakeTimerEntry[] = [];

  readonly schedule = (run: () => void, ms: number): ScheduledTimer => {
    const entry: FakeTimerEntry = {
      id: this.nextId++,
      at: this.now + ms,
      ms,
      run,
      cancelled: false,
      fired: false,
    };
    this.entries.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  };

  pending(): FakeTimerEntry[] {
    return this.entries.filter((entry) => !entry.cancelled && !entry.fired);
  }

  /** 按时间顺序推进 ms 毫秒，触发到期计时器并在每次触发后冲刷微任务。 */
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    while (true) {
      const next = this.pending()
        .filter((entry) => entry.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (next === undefined) break;
      this.now = next.at;
      next.fired = true;
      next.run();
      await flushMicrotasks();
    }
    this.now = target;
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface RecordedNotification {
  title: string;
  body: string;
  shown: boolean;
  click(): void;
}

interface FetchCall {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
}

function createHarness(options: {
  locale?: DesktopLocale;
  supported?: boolean;
  authHeaders?: () => Record<string, string>;
  fetchHandler?: (call: FetchCall, attemptIndex: number) => Promise<FetchResponseLike>;
} = {}) {
  const clock = new FakeClock();
  const started: Array<{ type: "prevent-app-suspension"; id: number }> = [];
  const stopped: number[] = [];
  let nextBlockerId = 0;
  const notifications: RecordedNotification[] = [];
  let openSettingsCount = 0;
  const logs: string[] = [];
  const calls: FetchCall[] = [];
  const streams: ControllableStream[] = [];
  let locale: DesktopLocale = options.locale ?? "zh-CN";
  let notificationsSupported = options.supported ?? true;

  const fetchMock: FetchLike = async (input, init) => {
    const call: FetchCall = {
      url: typeof input === "string" ? input : input.toString(),
      headers: { ...(init?.headers ?? {}) },
      signal: init?.signal,
    };
    const index = calls.length;
    calls.push(call);
    if (options.fetchHandler !== undefined) {
      return options.fetchHandler(call, index);
    }
    const controlled = createControllableStream();
    streams.push(controlled);
    return { ok: true, status: 200, body: controlled.stream };
  };

  const watcher = new RemoteAccessWatcher({
    authHeaders: options.authHeaders ?? (() => ({ Authorization: "Bearer test-token" })),
    powerSaveBlocker: {
      start: (type) => {
        const id = nextBlockerId++;
        started.push({ type, id });
        return id;
      },
      stop: (id) => {
        stopped.push(id);
      },
    },
    notifications: {
      isSupported: () => notificationsSupported,
      create: ({ title, body }) => {
        const listeners: Array<() => void> = [];
        const record: RecordedNotification = {
          title,
          body,
          shown: false,
          click: () => {
            for (const listener of listeners) listener();
          },
        };
        notifications.push(record);
        const fake: NotificationLike = {
          on: (_event, listener) => {
            listeners.push(listener);
            return fake;
          },
          show: () => {
            record.shown = true;
          },
        };
        return fake;
      },
    },
    text: () => desktopMessages(locale).remoteAccess,
    openRemoteAccessSettings: () => {
      openSettingsCount += 1;
    },
    log: (message) => logs.push(message),
    fetch: fetchMock,
    schedule: clock.schedule,
  });

  return {
    watcher,
    clock,
    started,
    stopped,
    notifications,
    get openSettingsCount() {
      return openSettingsCount;
    },
    logs,
    calls,
    streams,
    setLocale(next: DesktopLocale) {
      locale = next;
    },
    setSupported(supported: boolean) {
      notificationsSupported = supported;
    },
  };
}

function stateFrame(status: RemoteAccessState["status"]): string {
  const payload: RemoteAccessState = {
    status,
    enabled: status === "connecting" || status === "connected",
    hostname: "su.example.com",
    cloudflared: null,
    login: null,
    error: null,
  };
  return `event: state\ndata: ${JSON.stringify(payload)}\n\n`;
}

function activityFrame(
  action: RemoteAccessAction,
  deviceName = "iPad · Safari",
  detail: string | null = null,
): string {
  const payload: RemoteAccessActivity = {
    at: "2026-12-02T10:00:00.000Z",
    deviceId: "dev-1",
    deviceName,
    action,
    detail,
  };
  return `event: activity\ndata: ${JSON.stringify(payload)}\n\n`;
}

describe("远程访问事件流监视器（P5 桌面外壳）", () => {
  it("state connecting/connected 开防闲置休眠、不重复开；off/error/其他状态关阻止", async () => {
    const h = createHarness();
    h.watcher.setBaseUrl("http://127.0.0.1:8790/");
    await flushMicrotasks();

    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe("http://127.0.0.1:8790/api/v1/remote-access/events");
    expect(h.calls[0]!.headers["Authorization"]).toBe("Bearer test-token");

    const stream = h.streams[0]!;
    // connecting 开阻止（首个 id 为 0，验证 0 不被误判成未开启）
    stream.push(stateFrame("connecting"));
    await flushMicrotasks();
    expect(h.started).toEqual([{ type: "prevent-app-suspension", id: 0 }]);
    expect(h.stopped).toEqual([]);

    // connected 不重复开
    stream.push(stateFrame("connected"));
    await flushMicrotasks();
    expect(h.started).toHaveLength(1);
    expect(h.stopped).toEqual([]);

    // off 关阻止
    stream.push(stateFrame("off"));
    await flushMicrotasks();
    expect(h.stopped).toEqual([0]);

    // 再次 off 不重复关
    stream.push(stateFrame("off"));
    await flushMicrotasks();
    expect(h.stopped).toEqual([0]);

    // 重新 connected 开新的阻止，随后 error 关阻止
    stream.push(stateFrame("connected"));
    await flushMicrotasks();
    expect(h.started).toEqual([
      { type: "prevent-app-suspension", id: 0 },
      { type: "prevent-app-suspension", id: 1 },
    ]);

    stream.push(stateFrame("error"));
    await flushMicrotasks();
    expect(h.stopped).toEqual([0, 1]);

    // 其他非活跃状态（not_installed / signed_out / no_tunnel）同样关闭阻止
    for (const inactive of ["not_installed", "signed_out", "no_tunnel"] as const) {
      stream.push(stateFrame("connecting"));
      await flushMicrotasks();
      stream.push(stateFrame(inactive));
      await flushMicrotasks();
    }
    expect(h.started).toHaveLength(5);
    expect(h.stopped).toEqual([0, 1, 2, 3, 4]);

    h.watcher.stop();
  });

  it("activity 弹系统通知，8 种 action 中英文文案正确，点击回调打开设置页；不支持通知时不弹", async () => {
    const h = createHarness({ locale: "zh-CN" });
    h.watcher.setBaseUrl("http://127.0.0.1:8790/");
    await flushMicrotasks();
    const stream = h.streams[0]!;

    stream.push(activityFrame("pair_device", "iPad · Safari", "Chrome · Windows"));
    stream.push(activityFrame("disable", "iPad · Safari", null));
    await flushMicrotasks();

    expect(h.notifications).toHaveLength(2);
    expect(h.notifications[0]!.title).toBe("SuDuo 远程访问");
    expect(h.notifications[0]!.body).toBe("iPad · Safari 配对了新设备 Chrome · Windows");
    expect(h.notifications[0]!.shown).toBe(true);
    expect(h.notifications[1]!.body).toBe("iPad · Safari 关闭了远程访问");

    // 点击通知打开远程访问设置页
    h.notifications[0]!.click();
    expect(h.openSettingsCount).toBe(1);

    // 切换英文后通知使用英文文案
    h.setLocale("en");
    stream.push(activityFrame("create_tunnel", "iPad · Safari", "su.example.com"));
    await flushMicrotasks();
    expect(h.notifications[2]!.title).toBe("SuDuo Remote Access");
    expect(h.notifications[2]!.body).toBe("iPad · Safari created remote access tunnel su.example.com");

    // Notification.isSupported() 为假时不弹
    h.setSupported(false);
    stream.push(activityFrame("enable", "iPad · Safari", null));
    await flushMicrotasks();
    expect(h.notifications).toHaveLength(3);

    // 核对全部 8 种 action 的中英文（有 detail 与无 detail）
    const cases: Array<{ action: RemoteAccessAction; detail: string | null; zh: string; en: string }> = [
      {
        action: "pair_device",
        detail: "Chrome · Windows",
        zh: "iPad · Safari 配对了新设备 Chrome · Windows",
        en: "iPad · Safari paired a new device: Chrome · Windows",
      },
      {
        action: "pair_device",
        detail: null,
        zh: "iPad · Safari 配对了新设备",
        en: "iPad · Safari paired a new device",
      },
      {
        action: "remove_device",
        detail: "iPhone · Safari",
        zh: "iPad · Safari 移除了设备 iPhone · Safari",
        en: "iPad · Safari removed device iPhone · Safari",
      },
      {
        action: "remove_device",
        detail: null,
        zh: "iPad · Safari 移除了已配对设备",
        en: "iPad · Safari removed a paired device",
      },
      {
        action: "enable",
        detail: null,
        zh: "iPad · Safari 开启了远程访问",
        en: "iPad · Safari enabled remote access",
      },
      {
        action: "enable",
        detail: "su.example.com",
        zh: "iPad · Safari 开启了远程访问（su.example.com）",
        en: "iPad · Safari enabled remote access (su.example.com)",
      },
      {
        action: "disable",
        detail: null,
        zh: "iPad · Safari 关闭了远程访问",
        en: "iPad · Safari disabled remote access",
      },
      {
        action: "login",
        detail: null,
        zh: "iPad · Safari 发起了 Cloudflare 登录",
        en: "iPad · Safari started Cloudflare sign-in",
      },
      {
        action: "create_tunnel",
        detail: "su.example.com",
        zh: "iPad · Safari 创建了远程访问隧道 su.example.com",
        en: "iPad · Safari created remote access tunnel su.example.com",
      },
      {
        action: "create_tunnel",
        detail: null,
        zh: "iPad · Safari 创建了远程访问隧道",
        en: "iPad · Safari created a remote access tunnel",
      },
      {
        action: "unbind",
        detail: null,
        zh: "iPad · Safari 解绑了 Cloudflare 账号",
        en: "iPad · Safari unbound the Cloudflare account",
      },
      {
        action: "set_cloudflared_path",
        detail: "/opt/homebrew/bin/cloudflared",
        zh: "iPad · Safari 修改了 cloudflared 路径（/opt/homebrew/bin/cloudflared）",
        en: "iPad · Safari updated the cloudflared path (/opt/homebrew/bin/cloudflared)",
      },
      {
        action: "set_cloudflared_path",
        detail: "   ",
        zh: "iPad · Safari 修改了 cloudflared 路径",
        en: "iPad · Safari updated the cloudflared path",
      },
      {
        action: "key_login",
        detail: "iPhone · Safari",
        zh: "iPhone · Safari 用访问密钥登录了 SuDuo",
        en: "iPhone · Safari signed in with the access key",
      },
      {
        action: "key_login",
        detail: null,
        zh: "iPad · Safari 用访问密钥登录了 SuDuo",
        en: "iPad · Safari signed in with the access key",
      },
      {
        action: "key_regenerate",
        detail: null,
        zh: "iPad · Safari 重新生成了访问密钥",
        en: "iPad · Safari regenerated the access key",
      },
      {
        action: "key_set",
        detail: null,
        zh: "iPad · Safari 自定义了访问密钥",
        en: "iPad · Safari set a custom access key",
      },
      {
        action: "key_enable",
        detail: null,
        zh: "iPad · Safari 开启了访问密钥登录",
        en: "iPad · Safari enabled access key sign-in",
      },
      {
        action: "key_disable",
        detail: null,
        zh: "iPad · Safari 关闭了访问密钥登录",
        en: "iPad · Safari disabled access key sign-in",
      },
      {
        action: "key_unpause",
        detail: null,
        zh: "iPad · Safari 解除了访问密钥暂停",
        en: "iPad · Safari resumed access key sign-in",
      },
      {
        action: "key_login_paused",
        detail: null,
        zh: "多次输入错误，已暂停访问密钥登录 30 分钟",
        en: "Access key sign-in paused for 30 minutes after too many failed attempts",
      },
    ];
    for (const item of cases) {
      const activity = { deviceName: "iPad · Safari", action: item.action, detail: item.detail };
      expect(formatRemoteAccessActivityBody(activity, desktopMessages("zh-CN").remoteAccess)).toBe(item.zh);
      expect(formatRemoteAccessActivityBody(activity, desktopMessages("en").remoteAccess)).toBe(item.en);
    }

    h.watcher.stop();
  });

  it("流断开按 1s→5s→15s→30s→30s 重连、连上清零；断开超过 60 秒释放防休眠", async () => {
    const activeStreams: ControllableStream[] = [];
    // 第 0 次成功，第 1~4 次失败（覆盖 1s/5s/15s/30s/30s），第 5 次成功（验证退避清零）
    const h = createHarness({
      fetchHandler: async (_call, index) => {
        if (index === 0 || index === 5) {
          const controlled = createControllableStream();
          activeStreams.push(controlled);
          return { ok: true, status: 200, body: controlled.stream };
        }
        if (index === 2) {
          return { ok: false, status: 503, body: null };
        }
        throw new Error("connection refused");
      },
    });

    h.watcher.setBaseUrl("http://127.0.0.1:8790/");
    await flushMicrotasks();
    expect(h.calls).toHaveLength(1);

    // 收到 connected 开启防休眠
    activeStreams[0]!.push(stateFrame("connected"));
    await flushMicrotasks();
    expect(h.started).toEqual([{ type: "prevent-app-suspension", id: 0 }]);

    // t=0 流断开：同时挂起 1s 重连与 60s 断开宽限计时
    activeStreams[0]!.close();
    await flushMicrotasks();
    expect(h.clock.pending().map((timer) => timer.ms).sort((a, b) => a - b)).toEqual([1_000, DISCONNECT_GRACE_MS]);

    // t=1s 第 1 次重连失败 → 排 5s（t=6s）
    await h.clock.advance(1_000);
    expect(h.calls).toHaveLength(2);
    expect(h.stopped).toEqual([]);

    // t=6s 第 2 次重连返回 503 → 排 15s（t=21s）
    await h.clock.advance(5_000);
    expect(h.calls).toHaveLength(3);
    expect(h.stopped).toEqual([]);

    // t=21s 第 3 次重连失败 → 排 30s（t=51s）
    await h.clock.advance(15_000);
    expect(h.calls).toHaveLength(4);
    expect(h.stopped).toEqual([]);

    // t=51s 第 4 次重连失败 → 再排 30s（t=81s）；尚未满 60 秒，防休眠仍在
    await h.clock.advance(30_000);
    expect(h.calls).toHaveLength(5);
    expect(h.stopped).toEqual([]);

    // t=60s 断开满 60 秒 → 释放防休眠锁
    await h.clock.advance(9_000);
    expect(h.stopped).toEqual([0]);

    // t=81s 第 5 次重连成功 → 退避清零
    await h.clock.advance(21_000);
    expect(h.calls).toHaveLength(6);

    // 再次断开 → 下一次重连间隔应回到 1 秒
    activeStreams[1]!.close();
    await flushMicrotasks();
    expect(h.clock.pending().map((timer) => timer.ms)).toEqual([1_000]);

    expect(nextWatcherReconnectDelay(0)).toBe(RECONNECT_DELAYS_MS[0]);
    expect(nextWatcherReconnectDelay(1)).toBe(RECONNECT_DELAYS_MS[1]);
    expect(nextWatcherReconnectDelay(2)).toBe(RECONNECT_DELAYS_MS[2]);
    expect(nextWatcherReconnectDelay(3)).toBe(RECONNECT_DELAYS_MS[3]);
    expect(nextWatcherReconnectDelay(10)).toBe(RECONNECT_DELAYS_MS[3]);

    h.watcher.stop();
  });

  it("60 秒内重连成功不释放防休眠；读不到口令按同样节奏重试", async () => {
    let key: string | null = null;
    const h = createHarness({
      authHeaders: () => (key === null ? {} : { Authorization: `Bearer ${key}` }),
    });

    h.watcher.setBaseUrl("http://127.0.0.1:8790/");
    await flushMicrotasks();
    // 没口令不发 fetch，按 1s 退避重试
    expect(h.calls).toHaveLength(0);
    expect(h.clock.pending().map((timer) => timer.ms)).toEqual([1_000]);

    await h.clock.advance(1_000);
    expect(h.calls).toHaveLength(0);
    expect(h.clock.pending().map((timer) => timer.ms)).toEqual([5_000]);

    // 服务写出口令后下一次重试立即连上
    key = "fresh-key";
    await h.clock.advance(5_000);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.headers["Authorization"]).toBe("Bearer fresh-key");

    // 开启防休眠后短暂断开并在 1 秒后重连成功：60 秒宽限计时应被取消，不释放防休眠
    h.streams[0]!.push(stateFrame("connected"));
    await flushMicrotasks();
    h.streams[0]!.close();
    await flushMicrotasks();
    await h.clock.advance(1_000);
    expect(h.calls).toHaveLength(2);
    await h.clock.advance(120_000);
    expect(h.stopped).toEqual([]);

    h.watcher.stop();
  });

  it("baseUrl 变化时旧订阅断开、新订阅建立；stop() 后不再重连且防休眠立即关闭", async () => {
    const h = createHarness();
    h.watcher.setBaseUrl("http://127.0.0.1:8790/");
    await flushMicrotasks();

    const firstCall = h.calls[0]!;
    const firstStream = h.streams[0]!;
    firstStream.push(stateFrame("connected"));
    await flushMicrotasks();
    expect(h.started).toEqual([{ type: "prevent-app-suspension", id: 0 }]);

    // 换端口：旧连接被 abort，新连接指向新地址
    h.watcher.setBaseUrl("http://127.0.0.1:8791/");
    await flushMicrotasks();
    expect(firstCall.signal?.aborted).toBe(true);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.url).toBe("http://127.0.0.1:8791/api/v1/remote-access/events");

    // stop() 断开当前连接、立即关防休眠、清掉所有重连计时器
    const secondCall = h.calls[1]!;
    const secondStream = h.streams[1]!;
    h.watcher.stop();
    await flushMicrotasks();

    expect(secondCall.signal?.aborted).toBe(true);
    expect(h.stopped).toEqual([0]);
    expect(h.clock.pending()).toEqual([]);

    // stop() 后流再关闭或推进时间都不重连
    secondStream.close();
    await h.clock.advance(120_000);
    expect(h.calls).toHaveLength(2);
    expect(h.started).toHaveLength(1);
  });

  it("心跳行、retry 行、不认识的事件与坏 JSON 被忽略；跨 chunk 与多字节 UTF-8 帧正确解析", async () => {
    const h = createHarness();
    h.watcher.setBaseUrl("http://127.0.0.1:8790/");
    await flushMicrotasks();
    const stream = h.streams[0]!;

    stream.push("retry: 3000\n\n");
    stream.push(": ping 1733155200000\n\n");
    stream.push("event: future_event\ndata: {\"hello\":true}\n\n");
    stream.push("event: state\ndata: not-json\n\n");
    stream.push("event: activity\ndata: {\"deviceName\":\"x\",\"action\":\"unknown_action\",\"detail\":null}\n\n");
    await flushMicrotasks();

    expect(h.started).toEqual([]);
    expect(h.notifications).toEqual([]);

    // 跨 chunk 且切在中文 UTF-8 字节中间（使用 CRLF 换行）
    const raw = `event: activity\r\ndata: ${JSON.stringify({
      at: "2026-12-02T10:00:00.000Z",
      deviceId: "dev-2",
      deviceName: "小明的 iPad",
      action: "pair_device",
      detail: "公司的电脑",
    })}\r\n\r\n`;
    const encoded = new TextEncoder().encode(raw);
    // 故意按 7 字节切分，切断中文多字节序列和 \r\n 边界
    for (let offset = 0; offset < encoded.length; offset += 7) {
      stream.pushBytes(encoded.slice(offset, offset + 7));
    }
    await flushMicrotasks();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]!.body).toBe("小明的 iPad 配对了新设备 公司的电脑");

    // 直接测 parseSseFrame 边界
    expect(parseSseFrame(": ping 123")).toBeNull();
    expect(parseSseFrame("retry: 3000")).toBeNull();
    expect(parseSseFrame("event: state\ndata: {\"a\":1}\ndata: {\"b\":2}")).toEqual({
      event: "state",
      data: "{\"a\":1}\n{\"b\":2}",
    });

    h.watcher.stop();
  });
});
