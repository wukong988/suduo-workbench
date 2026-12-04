// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isRemoteHostUnavailable,
  isRemoteHostUnavailableResponse,
  markRemoteHostUnavailable,
  noteHttpErrorResponse,
  probeRemoteHost,
  resetConnectivityForTest,
} from "../src/api/connectivity.js";
import { RemoteHostUnavailablePage } from "../src/app/RemoteHostUnavailablePage.js";
import { createQueryClient } from "../src/app/queries.js";
import { ConnectionBanner } from "../src/app/shell/ConnectionBanner.js";
import {
  INSTALL_HINT_DISMISSED_KEY,
  InstallHint,
  isIosSafari,
  shouldShowInstallHint,
} from "../src/features/my-work/InstallHint.js";
import { LocaleBoundary } from "../src/i18n/provider.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  resetConnectivityForTest();
  window.localStorage.clear();
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  vi.unstubAllGlobals();
});

describe("连接状态：网络断开细条与远程源站不可达页", () => {
  it("navigator.onLine === false 时显示顶部细条「网络已断开」，恢复后自动消失", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={createQueryClient()}>
          <LocaleBoundary>
            <ConnectionBanner />
          </LocaleBoundary>
        </QueryClientProvider>,
      );
    });

    const bar = container.querySelector('[data-testid="network-offline-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain("网络已断开");

    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(container.querySelector('[data-testid="network-offline-bar"]')).toBeNull();
  });

  it("远程访问下 Cloudflare 502/503/504/520-530 非 SuDuo JSON 判为源站不可达，SuDuo JSON 或本机访问不判", () => {
    for (const status of [502, 503, 504, 520, 522, 524, 530]) {
      expect(isRemoteHostUnavailableResponse(status, null, true)).toBe(true);
      expect(isRemoteHostUnavailableResponse(status, { error: { code: "UPSTREAM_DOWN", message: "err" } }, true)).toBe(false);
      expect(isRemoteHostUnavailableResponse(status, null, false)).toBe(false);
    }
    expect(isRemoteHostUnavailableResponse(500, null, true)).toBe(false);
    expect(isRemoteHostUnavailableResponse(404, null, true)).toBe(false);

    noteHttpErrorResponse(530, null, true);
    expect(isRemoteHostUnavailable()).toBe(true);
  });

  it("RemoteHostUnavailablePage 点击重试探测 /healthz，通了自动清除不可达状态", async () => {
    markRemoteHostUnavailable();
    expect(isRemoteHostUnavailable()).toBe(true);

    const fakeFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={createQueryClient()}>
          <LocaleBoundary>
            <RemoteHostUnavailablePage onProbe={() => probeRemoteHost(fakeFetch)} />
          </LocaleBoundary>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="remote-host-unavailable"]')?.textContent).toContain(
      "Mac 上的 SuDuo 现在连不上",
    );

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="remote-host-retry"]')?.click();
    });

    expect(fakeFetch).toHaveBeenCalledWith(
      "/healthz",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(isRemoteHostUnavailable()).toBe(false);
  });
});

describe("InstallHint 显示条件", () => {
  const IPHONE_SAFARI_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  const IPAD_DESKTOP_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  const IPHONE_CHROME_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1";
  const MAC_SAFARI_UA = IPAD_DESKTOP_UA;

  it("仅在 iPhone / iPad Safari、远程访问、非 standalone 且未关闭时返回 true", () => {
    expect(isIosSafari(IPHONE_SAFARI_UA, 5)).toBe(true);
    expect(isIosSafari(IPAD_DESKTOP_UA, 5)).toBe(true);
    expect(isIosSafari(MAC_SAFARI_UA, 0)).toBe(false);
    expect(isIosSafari(IPHONE_CHROME_UA, 5)).toBe(false);

    const base = {
      userAgent: IPHONE_SAFARI_UA,
      maxTouchPoints: 5,
      remote: true,
      navigatorStandalone: false,
      displayModeStandalone: false,
      dismissed: false,
    };
    expect(shouldShowInstallHint(base)).toBe(true);
    expect(shouldShowInstallHint({ ...base, remote: false })).toBe(false);
    expect(shouldShowInstallHint({ ...base, navigatorStandalone: true })).toBe(false);
    expect(shouldShowInstallHint({ ...base, displayModeStandalone: true })).toBe(false);
    expect(shouldShowInstallHint({ ...base, dismissed: true })).toBe(false);
    expect(shouldShowInstallHint({ ...base, userAgent: IPHONE_CHROME_UA })).toBe(false);
  });

  it("点击关闭按钮后隐藏并记入 localStorage", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={createQueryClient()}>
          <LocaleBoundary>
            <InstallHint forceShow />
          </LocaleBoundary>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="install-hint"]')).not.toBeNull();

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="install-hint-dismiss"]')?.click();
    });

    expect(container.querySelector('[data-testid="install-hint"]')).toBeNull();
    expect(window.localStorage.getItem(INSTALL_HINT_DISMISSED_KEY)).toBe("1");
  });
});
