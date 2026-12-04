// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import {
  bindServiceWorkerNavigation,
  extractPushSubscriptionPayload,
  parseSafeInternalUrl,
  registerPushServiceWorker,
  resetPushNavigationForTest,
  resolveServiceWorkerRegistration,
  safeInternalUrl,
  shouldRegisterServiceWorker,
  SW_NAVIGATE_MESSAGE_TYPE,
  syncAppBadge,
  urlBase64ToUint8Array,
} from "../src/app/push.js";

const SW_SOURCE = readFileSync(resolve(__dirname, "../public/sw.js"), "utf8");

interface MockWindowClient {
  url: string;
  focused?: boolean;
  visibilityState?: string;
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
}

function loadServiceWorker(options: {
  origin?: string;
  clients?: MockWindowClient[];
  withBadgeApi?: boolean;
} = {}) {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const setAppBadge = vi.fn().mockResolvedValue(undefined);
  const clearAppBadge = vi.fn().mockResolvedValue(undefined);
  const skipWaiting = vi.fn().mockResolvedValue(undefined);
  const claim = vi.fn().mockResolvedValue(undefined);
  const matchAll = vi.fn().mockResolvedValue(options.clients ?? []);
  const openWindow = vi.fn().mockResolvedValue(null);

  const swSelf: Record<string, unknown> = {
    location: { origin: options.origin ?? "https://su.suduo.dev" },
    registration: { showNotification },
    navigator: options.withBadgeApi === false ? {} : { setAppBadge, clearAppBadge },
    clients: { matchAll, openWindow, claim },
    skipWaiting,
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };

  const sandbox = {
    self: swSelf,
    URL,
    Promise,
  };
  vm.runInNewContext(SW_SOURCE, sandbox, { filename: "sw.js" });

  const dispatch = async (type: string, event: Record<string, unknown> = {}) => {
    const waitPromises: Array<Promise<unknown>> = [];
    const wrapped = {
      ...event,
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(Promise.resolve(promise));
      },
    };
    for (const handler of listeners.get(type) ?? []) {
      handler(wrapped);
    }
    await Promise.all(waitPromises);
  };

  return {
    listeners,
    dispatch,
    showNotification,
    setAppBadge,
    clearAppBadge,
    skipWaiting,
    claim,
    matchAll,
    openWindow,
  };
}

afterEach(() => {
  resetPushNavigationForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Service Worker (public/sw.js)", () => {
  it("不注册 fetch 监听、不做缓存，install 调 skipWaiting，activate 调 clients.claim", async () => {
    const sw = loadServiceWorker();
    expect(sw.listeners.has("fetch")).toBe(false);
    expect(SW_SOURCE).not.toContain("caches");

    await sw.dispatch("install");
    expect(sw.skipWaiting).toHaveBeenCalledOnce();

    await sw.dispatch("activate");
    expect(sw.claim).toHaveBeenCalledOnce();
  });

  it("push 正常载荷：显示通知并按 badge 设置角标；badge 为 0 时清掉角标", async () => {
    const sw = loadServiceWorker();
    await sw.dispatch("push", {
      data: {
        json: () => ({
          title: "Codex 想运行命令",
          body: "pnpm test · 订单导出",
          url: "/sessions/s1",
          tag: "session:s1",
          badge: 3,
        }),
      },
    });

    expect(sw.showNotification).toHaveBeenCalledWith("Codex 想运行命令", {
      body: "pnpm test · 订单导出",
      tag: "session:s1",
      data: { url: "/sessions/s1" },
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
    });
    expect(sw.setAppBadge).toHaveBeenCalledWith(3);

    await sw.dispatch("push", {
      data: {
        json: () => ({
          title: "通知",
          body: "已清空",
          url: "/attention",
          tag: "clear",
          badge: 0,
        }),
      },
    });
    expect(sw.clearAppBadge).toHaveBeenCalledOnce();
  });

  it("push 坏载荷或空载荷仍显示兜底通知（满足 iOS 要求）", async () => {
    const sw = loadServiceWorker();
    await sw.dispatch("push", {
      data: {
        json: () => {
          throw new SyntaxError("invalid json");
        },
      },
    });
    expect(sw.showNotification).toHaveBeenCalledWith("SuDuo", {
      body: "有新的消息需要你处理",
      data: { url: "/attention" },
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
    });

    sw.showNotification.mockClear();
    await sw.dispatch("push", { data: null });
    expect(sw.showNotification).toHaveBeenCalledOnce();
  });

  it("notificationclick：同源已有窗口时聚焦并 postMessage 跳转，不新开窗口", async () => {
    const client: MockWindowClient = {
      url: "https://su.suduo.dev/my",
      focused: false,
      visibilityState: "visible",
      focus: vi.fn().mockResolvedValue(undefined),
      postMessage: vi.fn(),
      navigate: vi.fn().mockResolvedValue(undefined),
    };
    const sw = loadServiceWorker({ clients: [client] });
    const close = vi.fn();

    await sw.dispatch("notificationclick", {
      notification: { close, data: { url: "/sessions/s1" } },
    });

    expect(close).toHaveBeenCalledOnce();
    expect(client.focus).toHaveBeenCalledOnce();
    expect(client.postMessage).toHaveBeenCalledWith({
      type: SW_NAVIGATE_MESSAGE_TYPE,
      url: "/sessions/s1",
    });
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("notificationclick：无同源窗口时调用 clients.openWindow(url)", async () => {
    const otherOrigin: MockWindowClient = {
      url: "https://example.com/",
      focus: vi.fn(),
      postMessage: vi.fn(),
      navigate: vi.fn(),
    };
    const sw = loadServiceWorker({ clients: [otherOrigin] });
    const close = vi.fn();

    await sw.dispatch("notificationclick", {
      notification: { close, data: { url: "/p/p1/rooms/r1?message=m1" } },
    });

    expect(close).toHaveBeenCalledOnce();
    expect(otherOrigin.focus).not.toHaveBeenCalled();
    expect(sw.openWindow).toHaveBeenCalledWith("/p/p1/rooms/r1?message=m1");
  });

  it("safeUrlPath 拦截开放重定向绕过并回退到 /attention，正常站内路径保留 query 与 hash", async () => {
    const sw = loadServiceWorker({ origin: "https://su.suduo.dev" });
    const dangerousUrls = [
      "/\\evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "/\u0000/evil.com",
      "//evil.com",
      "https://evil.com",
      "javascript:alert(1)",
    ];

    for (const badUrl of dangerousUrls) {
      sw.showNotification.mockClear();
      sw.openWindow.mockClear();

      await sw.dispatch("push", {
        data: { json: () => ({ title: "通知", body: "内容", url: badUrl }) },
      });
      expect(sw.showNotification).toHaveBeenCalledWith(
        "通知",
        expect.objectContaining({ data: { url: "/attention" } }),
      );

      await sw.dispatch("notificationclick", {
        notification: { close: vi.fn(), data: { url: badUrl } },
      });
      expect(sw.openWindow).toHaveBeenCalledWith("/attention");
    }

    sw.openWindow.mockClear();
    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { url: "  /sessions/x?panel=changes#diff  " } },
    });
    expect(sw.openWindow).toHaveBeenCalledWith("/sessions/x?panel=changes#diff");
  });
});

describe("SW 注册、站内跳转桥接与角标工具", () => {
  it("只在远程 HTTPS 且支持 serviceWorker 时注册，本机或 HTTP 不注册", async () => {
    expect(shouldRegisterServiceWorker({ remote: true, protocol: "https:", hasServiceWorker: true })).toBe(true);
    expect(shouldRegisterServiceWorker({ remote: false, protocol: "https:", hasServiceWorker: true })).toBe(false);
    expect(shouldRegisterServiceWorker({ remote: true, protocol: "http:", hasServiceWorker: true })).toBe(false);
    expect(shouldRegisterServiceWorker({ remote: true, protocol: "https:", hasServiceWorker: false })).toBe(false);

    const register = vi.fn().mockResolvedValue({ scope: "/" });
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register },
      configurable: true,
    });

    expect(await registerPushServiceWorker({ remote: false, protocol: "http:", hasServiceWorker: true })).toBeNull();
    expect(register).not.toHaveBeenCalled();

    const reg = await registerPushServiceWorker({ remote: true, protocol: "https:", hasServiceWorker: true });
    expect(reg).toEqual({ scope: "/" });
    expect(register).toHaveBeenCalledWith("/sw.js");
  });

  it("收到 SW 发来的跳转消息时校验 origin 与安全站内地址，拒绝绕过并规范化正常路径", () => {
    const origin = window.location.origin;
    const dangerousUrls = [
      "/\\evil.com",
      "/\t/evil.com",
      "//evil.com",
      "https://evil.com",
      "javascript:alert(1)",
    ];
    for (const badUrl of dangerousUrls) {
      expect(parseSafeInternalUrl(badUrl, origin)).toBeNull();
      expect(safeInternalUrl(badUrl, origin)).toBe("/attention");
    }
    expect(parseSafeInternalUrl(" /sessions/x?panel=changes ", origin)).toBe("/sessions/x?panel=changes");
    expect(safeInternalUrl("/sessions/x?panel=changes", origin)).toBe("/sessions/x?panel=changes");

    const listeners = new Set<(event: MessageEvent) => void>();
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.add(fn),
        removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.delete(fn),
      },
      configurable: true,
    });

    const navigate = vi.fn();
    const unbind = bindServiceWorkerNavigation(navigate);

    for (const fn of listeners) {
      // 同源或空 origin 的正常站内路径放行并规范化
      fn({ origin, data: { type: SW_NAVIGATE_MESSAGE_TYPE, url: " /sessions/x?panel=changes " } } as MessageEvent);
      fn({ origin: "", data: { type: SW_NAVIGATE_MESSAGE_TYPE, url: "/sessions/s42" } } as MessageEvent);
      // 跨源消息（event.origin 非空且不等于当前站点）必须忽略
      fn({ origin: "https://evil.com", data: { type: SW_NAVIGATE_MESSAGE_TYPE, url: "/sessions/spoofed" } } as MessageEvent);
      // 各类非法或跨源 URL 必须忽略
      for (const badUrl of dangerousUrls) {
        fn({ origin, data: { type: SW_NAVIGATE_MESSAGE_TYPE, url: badUrl } } as MessageEvent);
      }
      fn({ origin, data: { type: "other", url: "/my" } } as MessageEvent);
    }

    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenNthCalledWith(1, "/sessions/x?panel=changes");
    expect(navigate).toHaveBeenNthCalledWith(2, "/sessions/s42");
    unbind();
  });

  it("resolveServiceWorkerRegistration 注册前检查 shouldRegisterServiceWorker 并等待 navigator.serviceWorker.ready 激活", async () => {
    // 1. 非远程 HTTPS 环境：即使 registerIfMissing=true 也不调用 register
    const registerLocal = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: vi.fn().mockResolvedValue(undefined),
        register: registerLocal,
        ready: Promise.resolve({ scope: "/unexpected" }),
      },
      configurable: true,
    });
    expect(
      await resolveServiceWorkerRegistration(true, {
        remote: false,
        protocol: "http:",
        hasServiceWorker: true,
      }),
    ).toBeNull();
    expect(registerLocal).not.toHaveBeenCalled();

    // 2. 远程 HTTPS 首次开启推送：调用 register("/sw.js") 后等待 ready 激活再返回激活后的 registration
    const installingReg = { scope: "/", active: null } as unknown as ServiceWorkerRegistration;
    const activeReg = { scope: "/", active: { state: "activated" } } as unknown as ServiceWorkerRegistration;
    let resolveReady: (reg: ServiceWorkerRegistration) => void = () => undefined;
    const readyPromise = new Promise<ServiceWorkerRegistration>((resolve) => {
      resolveReady = resolve;
    });
    const registerRemote = vi.fn().mockResolvedValue(installingReg);
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: vi.fn().mockResolvedValue(undefined),
        register: registerRemote,
        ready: readyPromise,
      },
      configurable: true,
    });

    let settledReg: ServiceWorkerRegistration | null | undefined;
    const pending = resolveServiceWorkerRegistration(true, {
      remote: true,
      protocol: "https:",
      hasServiceWorker: true,
    }).then((result) => {
      settledReg = result;
      return result;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(registerRemote).toHaveBeenCalledWith("/sw.js");
    // ready 尚未完成前不会提前返回 installingReg
    expect(settledReg).toBeUndefined();

    resolveReady(activeReg);
    expect(await pending).toBe(activeReg);
  });

  it("syncAppBadge：大于 0 设角标，为 0 清角标，不支持时静默跳过", () => {
    const setAppBadge = vi.fn().mockResolvedValue(undefined);
    const clearAppBadge = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "setAppBadge", { value: setAppBadge, configurable: true });
    Object.defineProperty(navigator, "clearAppBadge", { value: clearAppBadge, configurable: true });

    syncAppBadge(4);
    expect(setAppBadge).toHaveBeenCalledWith(4);

    syncAppBadge(0);
    expect(clearAppBadge).toHaveBeenCalledOnce();

    Object.defineProperty(navigator, "setAppBadge", { value: undefined, configurable: true });
    Object.defineProperty(navigator, "clearAppBadge", { value: undefined, configurable: true });
    expect(() => syncAppBadge(2)).not.toThrow();
    expect(() => syncAppBadge(0)).not.toThrow();
  });

  it("base64url 解码与订阅载荷提取正确，API 客户端方法打到对应路径", async () => {
    const bytes = urlBase64ToUint8Array("AQID");
    expect([...bytes]).toEqual([1, 2, 3]);

    const sub = {
      endpoint: "https://web.push.apple.com/test",
      toJSON: () => ({ keys: { p256dh: "BKey+1/2==", auth: "Auth/Key==" } }),
    } as unknown as PushSubscription;
    expect(extractPushSubscriptionPayload(sub)).toEqual({
      endpoint: "https://web.push.apple.com/test",
      keys: { p256dh: "BKey-1_2", auth: "Auth_Key" },
    });

    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/v1/attention") return new Response(JSON.stringify({ items: [], count: 0 }));
      if (input === "/api/v1/push/vapid-public-key") return new Response(JSON.stringify({ publicKey: "BPubKey" }));
      if (input === "/api/v1/push/subscription" && init?.method === "PUT") {
        return new Response(JSON.stringify({ deviceId: "d1", endpoint: "https://push.test/1", prefs: { events: {}, hideContent: false }, createdAt: "2026-12-03T00:00:00Z", lastSuccessAt: null }));
      }
      if (input === "/api/v1/push/subscription" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (input === "/api/v1/push/test" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, statusCode: 201 }));
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "unexpected" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await api.attention()).toEqual({ items: [], count: 0 });
    expect(await api.pushVapidPublicKey()).toEqual({ publicKey: "BPubKey" });
    await api.putPushSubscription({ endpoint: "https://push.test/1", keys: { p256dh: "k1", auth: "a1" } });
    await api.deletePushSubscription();
    expect(await api.sendTestPush()).toEqual({ ok: true, statusCode: 201 });
  });
});
