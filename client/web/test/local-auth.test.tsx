// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 路由整棵换成占位：这里只看根组件在「要口令」时换成整页说明。
vi.mock("@tanstack/react-router", () => ({
  RouterProvider: () => <div data-testid="router-placeholder" />,
}));
vi.mock("../src/app/router.js", () => ({ createAppRouter: () => ({}) }));

import { api, ApiClientError } from "../src/api/client.js";
import { isLocalAuthRequired, markLocalAuthRequired, probeLocalAuth, resetLocalAuthForTest } from "../src/api/local-auth.js";
import { AppRoot } from "../src/app/AppRoot.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** 本机接口凭口令（ADR-0026）：收到 401 LOCAL_AUTH_REQUIRED 整页切到「请从 SuDuo 启动入口打开」。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(element));
  return container;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  resetLocalAuthForTest();
  applyLocalePreference("zh-CN");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetLocalAuthForTest();
  applyLocalePreference("zh-CN");
});

describe("本机口令：请求结果", () => {
  it("401 LOCAL_AUTH_REQUIRED → 切页面并照常抛错；别的 401（远程登录过期）与别的错误不切", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(401, { error: { code: "AUTH_INVALID", message: "sign in" } }))
      .mockResolvedValueOnce(json(500, { error: { code: "RUNTIME_REQUEST_FAILED", message: "x" } }))
      .mockResolvedValueOnce(json(401, { error: { code: "LOCAL_AUTH_REQUIRED", message: "open from launcher" } }));
    vi.stubGlobal("fetch", fetch);
    await expect(api.getSettings()).rejects.toBeInstanceOf(ApiClientError);
    expect(isLocalAuthRequired()).toBe(false);
    await expect(api.getSettings()).rejects.toBeInstanceOf(ApiClientError);
    expect(isLocalAuthRequired()).toBe(false);
    await expect(api.getSettings()).rejects.toMatchObject({ status: 401, code: "LOCAL_AUTH_REQUIRED" });
    expect(isLocalAuthRequired()).toBe(true);
  });

  it("401 REMOTE_DEVICE_REQUIRED（远程设备没配对）也切页面", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json(401, { error: { code: "REMOTE_DEVICE_REQUIRED", message: "pair first" } }));
    vi.stubGlobal("fetch", fetch);
    await expect(api.getSettings()).rejects.toMatchObject({ status: 401, code: "REMOTE_DEVICE_REQUIRED" });
    expect(isLocalAuthRequired()).toBe(true);
  });

  it("上传（XHR）收到 401 LOCAL_AUTH_REQUIRED 也切页面", async () => {
    class FakeXhr {
      status = 0;
      responseText = "";
      upload = { onprogress: null as unknown };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.status = 401;
        this.responseText = JSON.stringify({ error: { code: "LOCAL_AUTH_REQUIRED", message: "open from launcher" } });
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    vi.stubGlobal("crypto", { randomUUID: () => "k" });
    const file = new File(["x"], "a.txt");
    await expect(api.uploadRequirementAttachment("r-1", file, "key", () => undefined)).rejects.toMatchObject({ status: 401 });
    expect(isLocalAuthRequired()).toBe(true);
  });

  it("实时事件连不上时问口令状态：确实没口令才切；连不上、已通过不切；短时间内不重复问", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json(200, { authenticated: true }));
    vi.stubGlobal("fetch", fetch);
    await probeLocalAuth();
    expect(fetch).toHaveBeenCalledWith("/api/v1/local-auth/status", expect.anything());
    expect(isLocalAuthRequired()).toBe(false);
    // 5 秒内再问不发请求。
    await probeLocalAuth();
    expect(fetch).toHaveBeenCalledTimes(1);

    resetLocalAuthForTest();
    const offline = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", offline);
    await probeLocalAuth();
    expect(isLocalAuthRequired()).toBe(false);
    // 连不上不占节流：服务回来后马上能再问。
    await probeLocalAuth();
    expect(offline).toHaveBeenCalledTimes(2);

    resetLocalAuthForTest();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(200, { authenticated: false })));
    await probeLocalAuth();
    expect(isLocalAuthRequired()).toBe(true);
  });
});

describe("本机口令：整页说明", () => {
  it("要口令时根组件换成说明页（两种打开方式与 pnpm start）；之前照常显示路由", async () => {
    const node = await render(<AppRoot />);
    expect(node.querySelector("[data-testid='router-placeholder']")).not.toBeNull();
    expect(node.querySelector("[data-testid='local-auth-required']")).toBeNull();
    await act(async () => markLocalAuthRequired());
    const page = node.querySelector("[data-testid='local-auth-required']");
    expect(page).not.toBeNull();
    expect(node.querySelector("[data-testid='router-placeholder']")).toBeNull();
    const t = messagesFor("zh-CN").setup.localAuth;
    expect(page!.querySelector("h1")?.textContent).toBe("请从 SuDuo 启动入口打开");
    expect(page!.textContent).toContain(t.desktopTitle);
    expect(page!.textContent).toContain(t.sourceTitle);
    expect(page!.querySelector("code")?.textContent).toBe("pnpm start");
    expect(page!.querySelector("button")?.textContent).toBe(t.reload);
  });

  it("书签 / localhost 的提示；桌面应用的窗口里按钮让外壳重新换码打开（不只是重新加载）", async () => {
    const reopen = vi.fn();
    (window as unknown as { suDuoDesktop?: unknown }).suDuoDesktop = { info: async () => ({}), setLocale: () => undefined, reopen };
    try {
      markLocalAuthRequired();
      const node = await render(<AppRoot />);
      const page = node.querySelector("[data-testid='local-auth-required']");
      expect(page?.textContent).toContain("127.0.0.1");
      expect(page?.textContent).not.toContain("重新加载后就能用");
      const button = page?.querySelector("button");
      expect(button?.textContent).toBe("重新打开");
      await act(async () => button?.click());
      expect(reopen).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { suDuoDesktop?: unknown }).suDuoDesktop;
    }
  });

  it("英文界面按英文显示", async () => {
    applyLocalePreference("en");
    markLocalAuthRequired();
    const node = await render(<AppRoot />);
    const page = node.querySelector("[data-testid='local-auth-required']");
    expect(page?.querySelector("h1")?.textContent).toBe("Open SuDuo from its launcher");
    expect(page?.textContent).toContain(messagesFor("en").setup.localAuth.sourceBody);
    expect(page?.textContent).not.toMatch(/[㐀-鿿]/);
  });

  it("远程域名收到 401 时显示访问密钥登录表单（可被钥匙串保存，含中英文与两种错误提示）", async () => {
    vi.stubGlobal("location", { ...window.location, hostname: "su.suduo.dev", search: "", reload: vi.fn() });
    markLocalAuthRequired();
    const node = await render(<AppRoot />);
    expect(node.querySelector("[data-testid='local-auth-required']")).toBeNull();
    const page = node.querySelector("[data-testid='remote-pairing-required']");
    expect(page).not.toBeNull();
    expect(page?.querySelector("h1")?.textContent).toBe("登录 SuDuo");

    const form = page?.querySelector<HTMLFormElement>("[data-testid='remote-key-login-form']");
    expect(form?.getAttribute("method")).toBe("post");
    expect(form?.getAttribute("action")).toBe("/auth/key");

    const username = form?.querySelector<HTMLInputElement>('input[name="username"]');
    expect(username?.type).toBe("hidden");
    expect(username?.value).toBe("SuDuo");
    expect(username?.getAttribute("autocomplete")).toBe("username");

    const password = form?.querySelector<HTMLInputElement>("[data-testid='remote-key-password']");
    expect(password?.name).toBe("password");
    expect(password?.type).toBe("password");
    expect(password?.getAttribute("autocomplete")).toBe("current-password");
    expect(password?.getAttribute("autocapitalize")).toBe("characters");

    const toggleVisibility = form?.querySelector<HTMLButtonElement>("[data-testid='remote-key-toggle-visibility']");
    expect(toggleVisibility).not.toBeNull();
    await act(async () => toggleVisibility?.click());
    expect(password?.type).toBe("text");
    await act(async () => toggleVisibility?.click());
    expect(password?.type).toBe("password");

    const deviceName = form?.querySelector<HTMLInputElement>("[data-testid='remote-key-device-name']");
    expect(deviceName?.name).toBe("name");
    expect(page?.querySelector("[data-testid='remote-key-error']")).toBeNull();
    expect(page?.textContent).toContain("也可以在 Mac 上 SuDuo 的 设置 › 远程访问 里扫码配对");

    // ?keyError=1 显示「密钥不对」
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.stubGlobal("location", { ...window.location, hostname: "su.suduo.dev", search: "?keyError=1", reload: vi.fn() });
    const err1Node = await render(<AppRoot />);
    expect(err1Node.querySelector("[data-testid='remote-key-error']")?.textContent).toBe("密钥不对");

    // ?keyError=locked 显示「尝试太多次，请稍后再试」
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.stubGlobal("location", { ...window.location, hostname: "su.suduo.dev", search: "?keyError=locked", reload: vi.fn() });
    const lockedNode = await render(<AppRoot />);
    expect(lockedNode.querySelector("[data-testid='remote-key-error']")?.textContent).toBe("尝试太多次，请稍后再试");

    // 英文界面完整翻译且无中文残留
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    applyLocalePreference("en");
    const enNode = await render(<AppRoot />);
    const enPage = enNode.querySelector("[data-testid='remote-pairing-required']");
    expect(enPage).not.toBeNull();
    expect(enPage?.querySelector("h1")?.textContent).toBe(messagesFor("en").setup.remotePairing.title);
    expect(enPage?.querySelector("[data-testid='remote-key-error']")?.textContent).toBe(
      messagesFor("en").setup.remotePairing.errorLocked,
    );
    expect(enPage?.textContent).toContain(messagesFor("en").setup.remotePairing.pairHint);
    expect(enPage?.textContent).not.toMatch(/[㐀-鿿]/);
  });
});
