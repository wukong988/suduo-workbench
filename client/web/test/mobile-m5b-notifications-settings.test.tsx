// @vitest-environment jsdom
import {
  DEFAULT_PUSH_EVENT_PREFERENCES,
  PUSH_EVENT_KEYS,
  type PushPreferences,
  type PushSubscriptionResponse,
} from "@suduo/client-contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { createQueryClient } from "../src/app/queries.js";
import * as remoteModule from "../src/app/remote.js";
import { NotificationsSection } from "../src/features/settings/sections/NotificationsSection.js";
import { LocaleBoundary } from "../src/i18n/provider.js";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const originalLocation = window.location;
const originalUserAgent = navigator.userAgent;

function setRemoteEnv(options: {
  remote?: boolean;
  protocol?: string;
  userAgent?: string;
  standalone?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
  permission?: NotificationPermission;
  requestPermission?: ReturnType<typeof vi.fn>;
  registration?: ServiceWorkerRegistration | null;
} = {}) {
  vi.spyOn(remoteModule, "isRemote").mockReturnValue(options.remote ?? true);
  Object.defineProperty(window, "location", {
    value: {
      ...originalLocation,
      protocol: options.protocol ?? "https:",
      hostname: options.remote === false ? "127.0.0.1" : "su.suduo.dev",
    },
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgent", {
    value:
      options.userAgent ??
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    configurable: true,
  });
  Object.defineProperty(navigator, "standalone", {
    value: options.standalone ?? true,
    configurable: true,
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === "(display-mode: standalone)" ? (options.standalone ?? true) : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));

  if (options.hasPushManager === false) {
    Reflect.deleteProperty(window, "PushManager");
  } else {
    vi.stubGlobal("PushManager", class PushManager {});
  }

  if (options.hasNotification === false) {
    Reflect.deleteProperty(window, "Notification");
  } else {
    const requestPermission = options.requestPermission ?? vi.fn().mockResolvedValue("granted");
    vi.stubGlobal(
      "Notification",
      Object.assign(vi.fn(), {
        permission: options.permission ?? "default",
        requestPermission,
      }),
    );
  }

  if (options.registration !== undefined) {
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: vi.fn().mockResolvedValue(options.registration ?? undefined),
        register: vi.fn().mockResolvedValue(options.registration),
        ready: Promise.resolve(options.registration),
      },
      configurable: true,
    });
  }
}

function makeFakeSubscription(endpoint = "https://web.push.apple.com/sub-1") {
  const unsubscribe = vi.fn().mockResolvedValue(true);
  const subscription = {
    endpoint,
    unsubscribe,
    toJSON: () => ({
      endpoint,
      keys: { p256dh: "BP256dhKey", auth: "AuthSecretKey" },
    }),
  } as unknown as PushSubscription;
  return { subscription, unsubscribe };
}

function makeSubResponse(prefs?: Partial<PushPreferences>): PushSubscriptionResponse {
  return {
    deviceId: "dev-1",
    endpoint: "https://web.push.apple.com/sub-1",
    prefs: {
      events: { ...DEFAULT_PUSH_EVENT_PREFERENCES, ...(prefs?.events ?? {}) },
      hideContent: prefs?.hideContent ?? false,
    },
    createdAt: "2026-12-03T00:00:00.000Z",
    lastSuccessAt: null,
  };
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount(): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={createQueryClient()}>
        <LocaleBoundary>
          <NotificationsSection />
        </LocaleBoundary>
      </QueryClientProvider>,
    );
  });
  await flush();
  return container;
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  Object.defineProperty(window, "location", { value: originalLocation, configurable: true });
  Object.defineProperty(navigator, "userAgent", { value: originalUserAgent, configurable: true });
  Object.defineProperty(navigator, "standalone", { value: false, configurable: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("设置 › 通知 › 推送到这台设备", () => {
  it("本机访问：只显示说明文字，不出开关或开启按钮", async () => {
    setRemoteEnv({ remote: false, protocol: "http:" });
    const node = await mount();

    const note = node.querySelector('[data-testid="settings-push-local-only"]');
    expect(note?.textContent).toContain("推送只发给经远程访问登录的手机 / 平板");
    expect(node.querySelector('[data-testid="settings-push-enable"]')).toBeNull();
    expect(node.querySelector('[data-testid="settings-push-enabled"]')).toBeNull();
  });

  it("远程 iOS 非主屏幕打开：显示「先添加到主屏幕」步骤说明", async () => {
    setRemoteEnv({ remote: true, protocol: "https:", standalone: false, hasPushManager: false, hasNotification: false });
    const node = await mount();

    const guide = node.querySelector('[data-testid="settings-push-ios-install"]');
    expect(guide?.textContent).toContain("先添加到主屏幕");
    expect(guide?.textContent).toContain("添加到主屏幕");
    expect(node.querySelector('[data-testid="settings-push-enable"]')).toBeNull();
  });

  it("远程其他不支持推送的浏览器：显示「这个浏览器不支持推送」", async () => {
    setRemoteEnv({
      remote: true,
      protocol: "https:",
      userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0",
      standalone: false,
      hasPushManager: false,
    });
    const node = await mount();

    expect(node.querySelector('[data-testid="settings-push-unsupported"]')?.textContent).toContain("这个浏览器不支持推送");
  });

  it("开启流程按顺序调用 requestPermission → 取公钥 → pushManager.subscribe → PUT 订阅，并展示默认偏好", async () => {
    const order: string[] = [];
    const { subscription } = makeFakeSubscription();
    const requestPermission = vi.fn(async () => {
      order.push("requestPermission");
      return "granted" as NotificationPermission;
    });
    const subscribe = vi.fn(async (opts: PushSubscriptionOptionsInit) => {
      order.push("subscribe");
      expect(opts.userVisibleOnly).toBe(true);
      expect(opts.applicationServerKey).toBeInstanceOf(Uint8Array);
      return subscription;
    });
    const reg = {
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(null),
        subscribe,
      },
    } as unknown as ServiceWorkerRegistration;

    setRemoteEnv({ remote: true, protocol: "https:", standalone: true, requestPermission, registration: reg });
    vi.spyOn(api, "pushVapidPublicKey").mockImplementation(async () => {
      order.push("vapidKey");
      return { publicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" };
    });
    const putSpy = vi.spyOn(api, "putPushSubscription").mockImplementation(async () => {
      order.push("putSubscription");
      return makeSubResponse();
    });

    const node = await mount();
    const enableBtn = node.querySelector<HTMLButtonElement>('[data-testid="settings-push-enable"]');
    expect(enableBtn).not.toBeNull();

    await act(async () => {
      enableBtn?.click();
    });
    await flush();

    expect(order).toEqual(["requestPermission", "vapidKey", "subscribe", "putSubscription"]);
    expect(putSpy).toHaveBeenCalledWith({
      endpoint: "https://web.push.apple.com/sub-1",
      keys: { p256dh: "BP256dhKey", auth: "AuthSecretKey" },
    });
    expect(node.querySelector('[data-testid="settings-push-enabled"]')).not.toBeNull();

    for (const key of PUSH_EVENT_KEYS) {
      const sw = node.querySelector(`[data-testid="settings-push-event"][data-event="${key}"]`);
      expect(sw?.getAttribute("aria-checked")).toBe(String(DEFAULT_PUSH_EVENT_PREFERENCES[key]));
    }
    expect(node.querySelector('[data-testid="settings-push-hide-content"]')?.getAttribute("aria-checked")).toBe("false");
  });

  it("通知权限被拒时显示去系统设置打开的提示，不调公钥与订阅接口", async () => {
    const requestPermission = vi.fn().mockResolvedValue("denied");
    const subscribe = vi.fn();
    const reg = {
      pushManager: { getSubscription: vi.fn().mockResolvedValue(null), subscribe },
    } as unknown as ServiceWorkerRegistration;

    setRemoteEnv({ remote: true, protocol: "https:", standalone: true, requestPermission, registration: reg });
    const vapidSpy = vi.spyOn(api, "pushVapidPublicKey");

    const node = await mount();
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="settings-push-enable"]')?.click();
    });
    await flush();

    expect(node.querySelector('[data-testid="settings-push-denied"]')?.textContent).toContain("通知权限已被拒绝");
    expect(vapidSpy).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("打开页面时检测已有订阅：不带 prefs PUT 一次恢复服务端已存偏好；改动开关、测试推送与关闭推送正常", async () => {
    const { subscription, unsubscribe } = makeFakeSubscription();
    const reg = {
      pushManager: { getSubscription: vi.fn().mockResolvedValue(subscription) },
    } as unknown as ServiceWorkerRegistration;

    setRemoteEnv({ remote: true, protocol: "https:", standalone: true, permission: "granted", registration: reg });

    const storedPrefs: PushPreferences = {
      events: { ...DEFAULT_PUSH_EVENT_PREFERENCES, approval: false, session_completed: true },
      hideContent: true,
    };
    const putSpy = vi.spyOn(api, "putPushSubscription").mockImplementation(async (req) => {
      if (req.prefs === undefined) {
        return makeSubResponse(storedPrefs);
      }
      return makeSubResponse({
        events: { ...storedPrefs.events, ...(req.prefs.events ?? {}) },
        hideContent: req.prefs.hideContent ?? storedPrefs.hideContent,
      });
    });
    const testSpy = vi.spyOn(api, "sendTestPush").mockResolvedValue({ ok: true, statusCode: 201 });
    const deleteSpy = vi.spyOn(api, "deletePushSubscription").mockResolvedValue(undefined);

    const node = await mount();

    // 打开页面时调用 PUT（不带 prefs）并恢复已存偏好
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]?.[0]).toEqual({
      endpoint: "https://web.push.apple.com/sub-1",
      keys: { p256dh: "BP256dhKey", auth: "AuthSecretKey" },
    });
    expect(node.querySelector('[data-testid="settings-push-event"][data-event="approval"]')?.getAttribute("aria-checked")).toBe("false");
    expect(node.querySelector('[data-testid="settings-push-event"][data-event="session_completed"]')?.getAttribute("aria-checked")).toBe("true");
    expect(node.querySelector('[data-testid="settings-push-hide-content"]')?.getAttribute("aria-checked")).toBe("true");

    // 切换事件开关 → 立即 PUT
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="settings-push-event"][data-event="approval"]')?.click();
    });
    await flush();
    expect(putSpy).toHaveBeenCalledTimes(2);
    expect(putSpy.mock.calls[1]?.[0].prefs?.events?.approval).toBe(true);

    // 切换锁屏不显示内容 → 立即 PUT
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="settings-push-hide-content"]')?.click();
    });
    await flush();
    expect(putSpy).toHaveBeenCalledTimes(3);
    expect(putSpy.mock.calls[2]?.[0].prefs?.hideContent).toBe(false);

    // 发送测试推送
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="settings-push-test"]')?.click();
    });
    await flush();
    expect(testSpy).toHaveBeenCalledOnce();

    // 关闭推送 → unsubscribe + DELETE
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="settings-push-disable"]')?.click();
    });
    await flush();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(deleteSpy).toHaveBeenCalledOnce();
    expect(node.querySelector('[data-testid="settings-push-enable"]')).not.toBeNull();
  });
});
