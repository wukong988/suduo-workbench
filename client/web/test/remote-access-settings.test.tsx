// @vitest-environment jsdom

import type {
  AgentDto,
  RemoteAccessAction,
  RemoteAccessKeyState,
  RemoteAccessState,
  RemoteDevicesResponse,
} from "@suduo/client-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ApiClientErrorMock = vi.hoisted(
  () =>
    class ApiClientError extends Error {
      constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly details?: Record<string, unknown>,
      ) {
        super(message);
        this.name = "ApiClientError";
      }
    },
);

const apiMocks = vi.hoisted(() => ({
  agentSettings: vi.fn(),
  codexAccount: vi.fn(),
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  getSettings: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  modelProvider: vi.fn(),
  requirementsSettings: vi.fn(),
  larkConnection: vi.fn(),
  getRemoteAccess: vi.fn(),
  remoteAccessEventsUrl: vi.fn(),
  setRemoteAccessCloudflared: vi.fn(),
  installRemoteAccessCloudflared: vi.fn(),
  startRemoteAccessLogin: vi.fn(),
  createRemoteAccessTunnel: vi.fn(),
  setRemoteAccessEnabled: vi.fn(),
  unbindRemoteAccess: vi.fn(),
  createRemotePairingCode: vi.fn(),
  listRemoteDevices: vi.fn(),
  removeRemoteDevice: vi.fn(),
  getRemoteAccessKey: vi.fn(),
  updateRemoteAccessKey: vi.fn(),
  startCodexLogin: vi.fn(),
  codexLoginStatus: vi.fn(),
  cancelCodexLogin: vi.fn(),
  codexLogout: vi.fn(),
  loginAgent: vi.fn(),
  recheckAgent: vi.fn(),
  agentFolderTrust: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  toast: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({ api: apiMocks, ApiClientError: ApiClientErrorMock }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, {
    success: toastMocks.success,
    error: toastMocks.error,
    warning: toastMocks.warning,
  }),
  Toaster: () => null,
}));

import { applyLocalePreference } from "../src/i18n/locale.js";
import { searchSettings, settingsSections } from "../src/features/settings/sections.js";
import { ChatGptAccountRow } from "../src/features/settings/sections/ChatGptAccount.js";
import { AgentLoginRow } from "../src/features/settings/sections/agents/AccessPanel.js";
import { ReadinessCard } from "../src/features/agents/ReadinessCard.js";
import {
  REMOTE_ACCESS_FAST_POLL_MS,
  REMOTE_ACCESS_IDLE_POLL_MS,
  RemoteAccessSection,
  remoteAccessPollIntervalMs,
} from "../src/features/settings/sections/RemoteAccessSection.js";
import {
  buttonByText,
  click,
  localSettings,
  MockEventSource,
  modelProviderSettings,
  renderSettings,
  requirementsSettings,
  setInputValue,
  settle,
  type SettingsHarness,
} from "./settings-harness.js";

/** 设置 › 远程访问（P4）：7 种状态、cloudflared 路径、登录、建隧道冲突/再登录、配对二维码、设备与记录、远程断开确认、SSE、远程登录提示。 */

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const originalLocation = window.location;

function setHostname(hostname: string): void {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...originalLocation,
      hostname,
      href: `https://${hostname}/`,
      origin: `https://${hostname}`,
      reload: vi.fn(),
    },
  });
}

function restoreHostname(): void {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: originalLocation,
  });
}

function makeState(patch: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    status: "connected",
    enabled: true,
    hostname: "su.example.com",
    cloudflared: { path: "/opt/homebrew/bin/cloudflared", version: "2026.2.0" },
    login: null,
    error: null,
    ...patch,
  };
}

function makeKeyState(patch: Partial<RemoteAccessKeyState> = {}): RemoteAccessKeyState {
  return {
    key: "K9M2PX",
    custom: false,
    enabled: true,
    paused: null,
    ...patch,
  };
}

function makeDevices(patch: Partial<RemoteDevicesResponse> = {}): RemoteDevicesResponse {
  return {
    devices: [
      {
        id: "dev-ipad",
        name: "Safari on iPad",
        pairedAt: "2026-12-01T08:00:00.000Z",
        pairedBy: { kind: "local" },
        lastUsedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        current: true,
      },
      {
        id: "dev-iphone",
        name: "Safari on iPhone",
        pairedAt: "2026-12-01T09:00:00.000Z",
        pairedBy: { kind: "device", deviceId: "dev-ipad", name: "Safari on iPad" },
        lastUsedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        current: false,
      },
    ],
    activity: [
      {
        at: new Date(Date.now() - 60_000).toISOString(),
        deviceId: "dev-ipad",
        deviceName: "Safari on iPad",
        action: "pair_device",
        detail: "Safari on iPhone",
      },
      {
        at: new Date(Date.now() - 120_000).toISOString(),
        deviceId: "dev-ipad",
        deviceName: "Safari on iPad",
        action: "create_tunnel",
        detail: "su.example.com",
      },
    ],
    currentDeviceId: "dev-ipad",
    ...patch,
  };
}

class TrackingEventSource extends MockEventSource {
  static tracked: TrackingEventSource[] = [];
  closed = false;
  constructor(url: string) {
    super(url);
    TrackingEventSource.tracked.push(this);
  }
  override close() {
    this.closed = true;
  }
}

let harness: SettingsHarness | null = null;
let standaloneRoot: Root | null = null;
let standaloneNode: HTMLDivElement | null = null;

async function openSection(): Promise<SettingsHarness> {
  harness = await renderSettings("/settings/remote-access");
  await settle();
  return harness;
}

async function renderStandalone(node: ReactNode): Promise<HTMLDivElement> {
  standaloneNode = document.createElement("div");
  document.body.append(standaloneNode);
  standaloneRoot = createRoot(standaloneNode);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => standaloneRoot?.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await settle();
  return standaloneNode;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
  }
}

async function mountRemoteAccessWithFakeTimers(): Promise<HTMLDivElement> {
  standaloneNode = document.createElement("div");
  document.body.append(standaloneNode);
  standaloneRoot = createRoot(standaloneNode);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    standaloneRoot?.render(
      <QueryClientProvider client={client}>
        <RemoteAccessSection />
      </QueryClientProvider>,
    ),
  );
  await flushMicrotasks();
  return standaloneNode;
}

const group = () => document.querySelector<HTMLElement>('[data-testid="settings-group-remote-access"]')!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  applyLocalePreference("zh-CN");
  setHostname("127.0.0.1");
  TrackingEventSource.tracked = [];
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", TrackingEventSource);

  apiMocks.agentSettings.mockResolvedValue({ defaultAgentId: "codex", agents: [] });
  apiMocks.codexModels.mockResolvedValue({ models: [], items: [] });
  apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
  apiMocks.getSettings.mockResolvedValue(localSettings());
  apiMocks.listMcpServers.mockResolvedValue({ items: [], statusAvailable: true });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
  apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings());
  apiMocks.larkConnection.mockResolvedValue({
    kind: "no_app",
    app: null,
    user: null,
    authorizedAt: null,
    accessExpiresAt: null,
    refreshExpiresAt: null,
    grantedScopes: [],
    missingScopes: [],
    reason: null,
    reloginSince: null,
    pendingLogin: null,
    proxyNote: null,
    saveFailed: false,
  });
  apiMocks.getRemoteAccess.mockResolvedValue(makeState());
  apiMocks.remoteAccessEventsUrl.mockReturnValue("/api/v1/remote-access/events?locale=zh-CN");
  apiMocks.listRemoteDevices.mockResolvedValue(makeDevices());
  apiMocks.setRemoteAccessEnabled.mockResolvedValue(makeState({ status: "off", enabled: false }));
  apiMocks.setRemoteAccessCloudflared.mockResolvedValue(makeState({ status: "signed_out", enabled: false, hostname: null }));
  apiMocks.startRemoteAccessLogin.mockResolvedValue({
    url: "https://dash.cloudflare.com/argotunnel?token=abc",
    expiresAt: new Date(Date.now() + 8 * 60_000).toISOString(),
  });
  apiMocks.createRemoteAccessTunnel.mockResolvedValue({ state: makeState(), conflict: null });
  apiMocks.unbindRemoteAccess.mockResolvedValue({
    state: makeState({ status: "signed_out", enabled: false, hostname: null }),
    tunnelDeleted: true,
    dnsRecordHostname: "su.example.com",
  });
  apiMocks.createRemotePairingCode.mockResolvedValue({
    url: "https://su.example.com/auth/pair?code=secret-code",
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  });
  apiMocks.removeRemoteDevice.mockResolvedValue(undefined);
  apiMocks.getRemoteAccessKey.mockResolvedValue(makeKeyState());
  apiMocks.updateRemoteAccessKey.mockResolvedValue(makeKeyState());
  apiMocks.codexAccount.mockResolvedValue({ mode: "none", email: null, plan: null, requiresOpenaiAuth: true });
  apiMocks.agentFolderTrust.mockResolvedValue({ state: "not_applicable" });
});

afterEach(async () => {
  await harness?.unmount();
  harness = null;
  await act(async () => standaloneRoot?.unmount());
  standaloneRoot = null;
  standaloneNode?.remove();
  standaloneNode = null;
  restoreHostname();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  applyLocalePreference("zh-CN");
});

describe("分组登记与搜索", () => {
  it("本机和远程都列出「远程访问」分组，且在网络代理之后，搜索能搜到", async () => {
    setHostname("127.0.0.1");
    const localIds = settingsSections(undefined, false).map((s) => s.id);
    expect(localIds).toContain("remote-access");
    expect(localIds.indexOf("remote-access")).toBe(localIds.indexOf("proxy") + 1);

    setHostname("su.example.com");
    const remoteIds = settingsSections(undefined, false).map((s) => s.id);
    expect(remoteIds).toContain("remote-access");

    const results = searchSettings("远程访问");
    expect(results.some((item) => item.section === "remote-access")).toBe(true);
    expect(searchSettings("Cloudflare").some((item) => item.section === "remote-access")).toBe(true);
    expect(searchSettings("paired devices").some((item) => item.section === "remote-access")).toBe(true);

    // 侧栏导航在本机与远程都有 remote-access 入口。
    await openSection();
    expect(document.querySelector('[data-testid="settings-nav-remote-access"]')).not.toBeNull();
  });
});

describe("7 种状态渲染", () => {
  const cases: Array<{ status: RemoteAccessState["status"]; label: string; patch: Partial<RemoteAccessState> }> = [
    { status: "not_installed", label: "未安装 cloudflared", patch: { status: "not_installed", enabled: false, hostname: null, cloudflared: null } },
    { status: "signed_out", label: "未登录 Cloudflare", patch: { status: "signed_out", enabled: false, hostname: null } },
    { status: "no_tunnel", label: "未建立隧道", patch: { status: "no_tunnel", enabled: false, hostname: null } },
    { status: "off", label: "已关闭", patch: { status: "off", enabled: false, hostname: "su.example.com" } },
    { status: "connecting", label: "正在连接", patch: { status: "connecting", enabled: true, hostname: "su.example.com" } },
    { status: "connected", label: "已连接", patch: { status: "connected", enabled: true, hostname: "su.example.com" } },
    {
      status: "error",
      label: "连接出错",
      patch: {
        status: "error",
        enabled: true,
        hostname: "su.example.com",
        error: { message: "tunnel exited with code 1", recentOutput: ["ERR connection refused", "INF retrying"] },
      },
    },
  ];

  for (const item of cases) {
    it(`渲染 ${item.status} 状态`, async () => {
      apiMocks.getRemoteAccess.mockResolvedValue(makeState(item.patch));
      await openSection();
      const pill = group().querySelector('[data-testid="remote-access-status"]');
      expect(pill?.getAttribute("data-status")).toBe(item.status);
      expect(pill?.textContent).toContain(item.label);
      expect(group().querySelector('[data-testid="remote-access-notice"]')?.textContent).toContain("流量经过 Cloudflare");

      const urlNode = group().querySelector('[data-testid="remote-access-url"]');
      if (item.status === "connecting" || item.status === "connected") {
        expect(urlNode?.textContent).toBe("https://su.example.com");
        expect(group().querySelector('[data-testid="remote-access-copy-url"]')).not.toBeNull();
      } else {
        expect(urlNode).toBeNull();
      }

      const toggle = group().querySelector('[data-testid="remote-access-toggle"]');
      if (item.status === "off" || item.status === "connecting" || item.status === "connected" || item.status === "error") {
        expect(toggle).not.toBeNull();
      } else {
        expect(toggle).toBeNull();
      }

      const pairButton = group().querySelector<HTMLButtonElement>('[data-testid="remote-access-pair-button"]');
      if (item.status === "connected") {
        expect(pairButton?.disabled).toBe(false);
        expect(group().querySelector('[data-testid="remote-access-pair-hint"]')).toBeNull();
      } else {
        expect(pairButton?.disabled).toBe(true);
        expect(group().querySelector('[data-testid="remote-access-pair-hint"]')?.textContent).toContain("连上后才能配对");
      }
    });
  }

  it("error 状态可展开最近输出并点重试重新开启", async () => {
    apiMocks.getRemoteAccess.mockResolvedValue(
      makeState({
        status: "error",
        enabled: true,
        error: { message: "dial tcp timeout", recentOutput: ["line 1", "line 2"] },
      }),
    );
    apiMocks.setRemoteAccessEnabled.mockResolvedValue(makeState({ status: "connecting", enabled: true }));
    await openSection();

    expect(group().querySelector('[data-testid="remote-access-error"]')?.textContent).toContain("dial tcp timeout");
    await click(group().querySelector('[data-testid="remote-access-error-toggle"]'));
    expect(group().querySelector('[data-testid="remote-access-error-output"]')?.textContent).toContain("line 1\nline 2");

    await click(group().querySelector('[data-testid="remote-access-retry"]'));
    expect(apiMocks.setRemoteAccessEnabled).toHaveBeenCalledWith({ enabled: true });
    expect(group().querySelector('[data-testid="remote-access-status"]')?.getAttribute("data-status")).toBe("connecting");
  });
});

describe("cloudflared 与 Cloudflare 登录", () => {
  it("cloudflared 未找到时显示安装说明并支持手动路径提交", async () => {
    apiMocks.getRemoteAccess.mockResolvedValue(
      makeState({ status: "not_installed", enabled: false, hostname: null, cloudflared: null }),
    );
    apiMocks.setRemoteAccessCloudflared.mockResolvedValue(
      makeState({
        status: "signed_out",
        enabled: false,
        hostname: null,
        cloudflared: { path: "/usr/local/bin/cloudflared", version: "2026.2.0" },
      }),
    );
    await openSection();

    const notInstalled = group().querySelector('[data-testid="remote-access-not-installed"]');
    expect(notInstalled?.textContent).toContain("没找到 cloudflared");
    expect(notInstalled?.textContent).toContain("brew install cloudflared");

    const input = group().querySelector<HTMLInputElement>('[data-testid="remote-access-cloudflared-path"]');
    await act(async () => setInputValue(input, "/usr/local/bin/cloudflared"));
    await click(group().querySelector('[data-testid="remote-access-cloudflared-detect"]'));

    expect(apiMocks.setRemoteAccessCloudflared).toHaveBeenCalledWith({ path: "/usr/local/bin/cloudflared" });
    expect(group().querySelector('[data-testid="remote-access-status"]')?.getAttribute("data-status")).toBe("signed_out");
    expect(group().querySelector('[data-testid="remote-access-cloudflared-info"]')?.textContent).toContain("/usr/local/bin/cloudflared");
  });

  it("一键安装：点了开始安装并显示安装中（3 秒轮询）", async () => {
    apiMocks.getRemoteAccess.mockResolvedValue(makeState({ status: "not_installed", enabled: false, hostname: null, cloudflared: null }));
    apiMocks.installRemoteAccessCloudflared.mockResolvedValue(
      makeState({ status: "not_installed", enabled: false, hostname: null, cloudflared: null, install: { status: "installing" } }),
    );
    await openSection();
    const button = group().querySelector<HTMLButtonElement>('[data-testid="remote-access-install-cloudflared"]');
    expect(button?.textContent).toContain("一键安装");
    await click(button);
    expect(apiMocks.installRemoteAccessCloudflared).toHaveBeenCalledTimes(1);
    expect(group().querySelector('[data-testid="remote-access-install-cloudflared"]')?.textContent).toContain("正在下载并安装");
    expect(
      remoteAccessPollIntervalMs(false, makeState({ status: "not_installed", cloudflared: null, install: { status: "installing" } })),
    ).toBe(3_000);
  });

  it("一键安装失败：按原因说明并给原始报错", async () => {
    apiMocks.getRemoteAccess.mockResolvedValue(
      makeState({
        status: "not_installed",
        enabled: false,
        hostname: null,
        cloudflared: null,
        install: { status: "failed", reason: "checksum_mismatch", detail: "cloudflared-darwin-arm64.tgz: aaa ≠ bbb" },
      }),
    );
    await openSection();
    const failed = group().querySelector('[data-testid="remote-access-install-failed"]');
    expect(failed?.getAttribute("data-reason")).toBe("checksum_mismatch");
    expect(failed?.textContent).toContain("和官方校验值对不上");
    expect(failed?.textContent).toContain("aaa ≠ bbb");
  });

  it("Cloudflare 登录显示授权链接（新标签页打开）与倒计时", async () => {
    const expiresAt = new Date(Date.now() + 7 * 60_000 + 30_000).toISOString();
    apiMocks.getRemoteAccess.mockResolvedValue(
      makeState({ status: "signed_out", enabled: false, hostname: null, login: null }),
    );
    apiMocks.startRemoteAccessLogin.mockResolvedValue({
      url: "https://dash.cloudflare.com/argotunnel?token=xyz",
      expiresAt,
    });
    await openSection();

    await click(group().querySelector('[data-testid="remote-access-login-start"]'));
    expect(apiMocks.startRemoteAccessLogin).toHaveBeenCalledTimes(1);

    const link = group().querySelector<HTMLAnchorElement>('[data-testid="remote-access-login-url"]');
    expect(link?.getAttribute("href")).toBe("https://dash.cloudflare.com/argotunnel?token=xyz");
    expect(link?.getAttribute("target")).toBe("_blank");
    const countdown = group().querySelector('[data-testid="remote-access-login-countdown"]');
    expect(countdown?.textContent).toMatch(/剩余 7:\d\d/);
    expect(group().querySelector('[data-testid="remote-access-login-pending"]')?.textContent).toContain("Authorize");
  });
});

describe("建立隧道与改域名", () => {
  it("建隧道遇到 conflict 时展示现有记录与原话，点覆盖带 overwrite: true 重发", async () => {
    apiMocks.getRemoteAccess.mockResolvedValue(
      makeState({ status: "no_tunnel", enabled: false, hostname: null }),
    );
    apiMocks.createRemoteAccessTunnel
      .mockResolvedValueOnce({
        state: makeState({ status: "no_tunnel", enabled: false, hostname: null }),
        conflict: {
          message: "Failed to add route: record already exists",
          records: [{ type: "CNAME", value: "old.example.com" }],
        },
      })
      .mockResolvedValueOnce({
        state: makeState({ status: "connecting", enabled: true, hostname: "su.example.com" }),
        conflict: null,
      });

    await openSection();
    const input = group().querySelector<HTMLInputElement>('[data-testid="remote-access-hostname-input"]');
    await act(async () => setInputValue(input, "su.example.com"));
    await click(group().querySelector('[data-testid="remote-access-tunnel-create"]'));

    expect(apiMocks.createRemoteAccessTunnel).toHaveBeenNthCalledWith(1, { hostname: "su.example.com" });
    const conflictBox = group().querySelector('[data-testid="remote-access-conflict"]');
    expect(conflictBox?.textContent).toContain("CNAME");
    expect(conflictBox?.textContent).toContain("old.example.com");
    expect(conflictBox?.textContent).toContain("Failed to add route: record already exists");

    await click(group().querySelector('[data-testid="remote-access-conflict-overwrite"]'));
    expect(apiMocks.createRemoteAccessTunnel).toHaveBeenNthCalledWith(2, { hostname: "su.example.com", overwrite: true });
    expect(group().querySelector('[data-testid="remote-access-conflict"]')).toBeNull();
    expect(group().querySelector('[data-testid="remote-access-status"]')?.getAttribute("data-status")).toBe("connecting");
  });

  it("改域名收到 REMOTE_ACCESS_LOGIN_REQUIRED 时出现再登录提示与登录按钮", async () => {
    apiMocks.getRemoteAccess.mockResolvedValue(makeState({ status: "connected", enabled: true, hostname: "su.example.com" }));
    apiMocks.createRemoteAccessTunnel.mockRejectedValueOnce(
      new ApiClientErrorMock(400, "REMOTE_ACCESS_LOGIN_REQUIRED", "login required"),
    );

    await openSection();
    await click(group().querySelector('[data-testid="remote-access-change-hostname"]'));
    const input = group().querySelector<HTMLInputElement>('[data-testid="remote-access-hostname-input"]');
    await act(async () => setInputValue(input, "new.example.com"));
    await click(group().querySelector('[data-testid="remote-access-tunnel-create"]'));

    const banner = group().querySelector('[data-testid="remote-access-login-required"]');
    expect(banner?.textContent).toContain("改域名要再登录一次 Cloudflare");

    await click(group().querySelector('[data-testid="remote-access-relogin"]'));
    expect(apiMocks.startRemoteAccessLogin).toHaveBeenCalledTimes(1);
    expect(group().querySelector('[data-testid="remote-access-login-url"]')).not.toBeNull();
  });
});

describe("配对二维码、设备列表与操作记录", () => {
  it("配对对话框展示 uqr 生成的二维码 SVG、链接和 5 分钟倒计时", async () => {
    await openSection();
    await click(group().querySelector('[data-testid="remote-access-pair-button"]'));

    expect(apiMocks.createRemotePairingCode).toHaveBeenCalledTimes(1);
    const dialog = document.querySelector('[data-testid="remote-access-pair-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("用要配对的设备的相机扫码");
    const svg = dialog?.querySelector('[data-testid="remote-access-pair-qr"] svg');
    expect(svg).not.toBeNull();
    expect(dialog?.querySelector('[data-testid="remote-access-pair-url"]')?.textContent).toBe(
      "https://su.example.com/auth/pair?code=secret-code",
    );
    expect(dialog?.querySelector('[data-testid="remote-access-pair-countdown"]')?.textContent).toMatch(/4:\d\d|5:00/);
  });

  it("配对对话框开着时，轮询设备列表发现新设备：关掉二维码并提示已配对", async () => {
    vi.useFakeTimers();
    try {
      const node = await mountRemoteAccessWithFakeTimers();
      await act(async () => {
        node.querySelector<HTMLButtonElement>('[data-testid="remote-access-pair-button"]')?.click();
      });
      await flushMicrotasks();
      expect(document.querySelector('[data-testid="remote-access-pair-dialog"]')).not.toBeNull();

      apiMocks.listRemoteDevices.mockResolvedValue(
        makeDevices({
          devices: [
            ...makeDevices().devices,
            {
              id: "dev-new",
              name: "iPad · Safari",
              pairedAt: new Date(Date.now() + 1_000).toISOString(),
              pairedBy: { kind: "local" },
              lastUsedAt: new Date().toISOString(),
              current: false,
            },
          ],
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_ACCESS_FAST_POLL_MS);
      });
      await flushMicrotasks();
      expect(document.querySelector('[data-testid="remote-access-pair-dialog"]')).toBeNull();
      expect(node.textContent).toContain("iPad · Safari");
      expect(toastMocks.success).toHaveBeenCalledTimes(1);
      const toastContent = toastMocks.success.mock.calls[0]?.[0] as { props?: { children?: unknown } } | undefined;
      expect(toastContent?.props?.children).toBe("已配对：iPad · Safari");
    } finally {
      vi.useRealTimers();
    }
  });

  it("设备列表显示「这台设备」「由 Mac 配对」「由 X 配对」及 8 种操作记录", async () => {
    const allActions: RemoteAccessAction[] = [
      "pair_device",
      "remove_device",
      "enable",
      "disable",
      "login",
      "create_tunnel",
      "unbind",
      "set_cloudflared_path",
    ];
    apiMocks.listRemoteDevices.mockResolvedValue(
      makeDevices({
        activity: allActions.map((action, index) => ({
          at: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
          deviceId: "dev-ipad",
          deviceName: "Safari on iPad",
          action,
          detail: action === "create_tunnel" ? "su.example.com" : null,
        })),
      }),
    );

    await openSection();
    const deviceRows = [...group().querySelectorAll<HTMLElement>('[data-testid="remote-access-device"]')];
    expect(deviceRows).toHaveLength(2);
    expect(deviceRows[0]?.textContent).toContain("Safari on iPad");
    expect(deviceRows[0]?.querySelector('[data-testid="remote-access-device-current"]')?.textContent).toContain("这台设备");
    expect(deviceRows[0]?.textContent).toContain("由 Mac 配对");

    expect(deviceRows[1]?.textContent).toContain("Safari on iPhone");
    expect(deviceRows[1]?.querySelector('[data-testid="remote-access-device-current"]')).toBeNull();
    expect(deviceRows[1]?.textContent).toContain("由 Safari on iPad 配对");

    const activityRows = [...group().querySelectorAll<HTMLElement>('[data-testid="remote-access-activity-item"]')];
    expect(activityRows).toHaveLength(8);
    expect(activityRows.find((r) => r.getAttribute("data-action") === "create_tunnel")?.textContent).toContain("su.example.com");
  });
});

describe("远程断开确认与本机行为区分", () => {
  it("本机操作：关开关、改域名、移除这台设备不弹断开确认；解除绑定弹普通确认并展示删 DNS 与隧道提示", async () => {
    setHostname("127.0.0.1");
    apiMocks.unbindRemoteAccess.mockResolvedValue({
      state: makeState({ status: "signed_out", enabled: false, hostname: null }),
      tunnelDeleted: false,
      dnsRecordHostname: "su.example.com",
    });
    await openSection();

    // 本机关开关直接生效，不弹确认框。
    await click(group().querySelector('[data-testid="remote-access-toggle"]'));
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(apiMocks.setRemoteAccessEnabled).toHaveBeenCalledWith({ enabled: false });

    // 本机移除「这台设备」直接调用，不弹断开确认。
    const selfRemove = group().querySelector('[data-testid="remote-access-device"][data-current="true"] [data-testid="remote-access-device-remove"]');
    await click(selfRemove);
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(apiMocks.removeRemoteDevice).toHaveBeenCalledWith("dev-ipad");

    // 本机解除绑定弹普通确认（不含「这台设备会立刻断开」）。
    await click(group().querySelector('[data-testid="remote-access-unbind"]'));
    const dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).not.toContain("这台设备会立刻断开");
    await click(buttonByText(dialog!, "解除绑定"));

    expect(apiMocks.unbindRemoteAccess).toHaveBeenCalledTimes(1);
    const resultBanner = group().querySelector('[data-testid="remote-access-unbind-result"]');
    expect(resultBanner?.textContent).toContain("到 Cloudflare 后台删掉 su.example.com 这条解析记录");
    expect(resultBanner?.textContent).toContain("Zero Trust → Networks → Tunnels");
  });

  it("远程操作：关开关、解除绑定、改域名、移除这台设备都弹断开确认", async () => {
    setHostname("su.example.com");
    await openSection();

    // 1) 关开关
    await click(group().querySelector('[data-testid="remote-access-toggle"]'));
    let dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog?.textContent).toContain("这台设备会立刻断开，要回到 Mac 前才能重新打开");
    expect(apiMocks.setRemoteAccessEnabled).not.toHaveBeenCalled();
    await click(buttonByText(dialog!, "取消"));

    // 2) 移除「这台设备」弹断开确认；移除别的设备不弹
    const otherRemove = group().querySelector('[data-testid="remote-access-device"][data-current="false"] [data-testid="remote-access-device-remove"]');
    await click(otherRemove);
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(apiMocks.removeRemoteDevice).toHaveBeenCalledWith("dev-iphone");

    const selfRemove = group().querySelector('[data-testid="remote-access-device"][data-current="true"] [data-testid="remote-access-device-remove"]');
    await click(selfRemove);
    dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog?.textContent).toContain("这台设备会立刻断开，要回到 Mac 前才能重新打开");
    expect(apiMocks.removeRemoteDevice).toHaveBeenCalledTimes(1);
    await click(buttonByText(dialog!, "移除并断开"));
    expect(apiMocks.removeRemoteDevice).toHaveBeenCalledWith("dev-ipad");

    // 3) 改域名弹断开确认，并加「所有设备都要重新配对」
    await click(group().querySelector('[data-testid="remote-access-change-hostname"]'));
    const input = group().querySelector<HTMLInputElement>('[data-testid="remote-access-hostname-input"]');
    await act(async () => setInputValue(input, "next.example.com"));
    await click(group().querySelector('[data-testid="remote-access-tunnel-create"]'));
    dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog?.textContent).toContain("这台设备会立刻断开，要回到 Mac 前才能重新打开");
    expect(dialog?.textContent).toContain("所有设备都要重新配对");
    expect(apiMocks.createRemoteAccessTunnel).not.toHaveBeenCalled();
    await click(buttonByText(dialog!, "取消"));

    // 4) 解除绑定弹断开确认
    await click(group().querySelector('[data-testid="remote-access-unbind"]'));
    dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog?.textContent).toContain("这台设备会立刻断开，要回到 Mac 前才能重新打开");
    expect(apiMocks.unbindRemoteAccess).not.toHaveBeenCalled();
    await click(buttonByText(dialog!, "解除绑定并断开"));
    expect(apiMocks.unbindRemoteAccess).toHaveBeenCalledTimes(1);
  });
});

describe("按状态轮询（不常驻 EventSource）", () => {
  it("RemoteAccessSection 不创建远程访问 EventSource，按状态在 3 秒与 30 秒之间切换轮询间隔", async () => {
    expect(remoteAccessPollIntervalMs(true, makeState({ status: "connected" }))).toBe(REMOTE_ACCESS_FAST_POLL_MS);
    expect(
      remoteAccessPollIntervalMs(
        false,
        makeState({
          status: "signed_out",
          login: { url: "https://dash.cloudflare.com/argotunnel?token=1", expiresAt: new Date(Date.now() + 60_000).toISOString() },
        }),
      ),
    ).toBe(REMOTE_ACCESS_FAST_POLL_MS);
    expect(remoteAccessPollIntervalMs(false, makeState({ status: "connecting" }))).toBe(REMOTE_ACCESS_FAST_POLL_MS);
    expect(remoteAccessPollIntervalMs(false, makeState({ status: "error" }))).toBe(REMOTE_ACCESS_FAST_POLL_MS);
    expect(remoteAccessPollIntervalMs(false, makeState({ status: "connected", login: null }))).toBe(REMOTE_ACCESS_IDLE_POLL_MS);
    expect(remoteAccessPollIntervalMs(false, makeState({ status: "off", login: null }))).toBe(REMOTE_ACCESS_IDLE_POLL_MS);

    vi.useFakeTimers();
    try {
      apiMocks.getRemoteAccess.mockResolvedValueOnce(makeState({ status: "connecting", enabled: true }));
      apiMocks.getRemoteAccess.mockResolvedValue(makeState({ status: "connected", enabled: true, hostname: "su.example.com" }));
      const node = await mountRemoteAccessWithFakeTimers();

      // 不再为远程访问建立常驻 SSE。
      expect(TrackingEventSource.tracked.filter((es) => es.url.startsWith("/api/v1/remote-access/events"))).toHaveLength(0);
      expect(apiMocks.remoteAccessEventsUrl).not.toHaveBeenCalled();
      expect(node.querySelector('[data-testid="remote-access-status"]')?.getAttribute("data-status")).toBe("connecting");

      // connecting 状态：3 秒后轮询一次，切到 connected。
      const stateCallsAfterMount = apiMocks.getRemoteAccess.mock.calls.length;
      const deviceCallsAfterMount = apiMocks.listRemoteDevices.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_ACCESS_FAST_POLL_MS);
      });
      await flushMicrotasks();
      expect(apiMocks.getRemoteAccess.mock.calls.length).toBe(stateCallsAfterMount + 1);
      expect(apiMocks.listRemoteDevices.mock.calls.length).toBe(deviceCallsAfterMount + 1);
      expect(node.querySelector('[data-testid="remote-access-status"]')?.getAttribute("data-status")).toBe("connected");

      // connected 空闲状态：3 秒不再高频轮询，满 30 秒才再拉一次。
      const callsWhenConnected = apiMocks.getRemoteAccess.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_ACCESS_FAST_POLL_MS * 3);
      });
      await flushMicrotasks();
      expect(apiMocks.getRemoteAccess.mock.calls.length).toBe(callsWhenConnected);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOTE_ACCESS_IDLE_POLL_MS - REMOTE_ACCESS_FAST_POLL_MS * 3);
      });
      await flushMicrotasks();
      expect(apiMocks.getRemoteAccess.mock.calls.length).toBe(callsWhenConnected + 1);

      // 窗口回到前台（visibilitychange -> react-query refetchOnWindowFocus）时立即刷新。
      const callsBeforeFocus = apiMocks.getRemoteAccess.mock.calls.length;
      const devicesBeforeFocus = apiMocks.listRemoteDevices.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new Event("visibilitychange"));
      });
      await flushMicrotasks();
      expect(apiMocks.getRemoteAccess.mock.calls.length).toBe(callsBeforeFocus + 1);
      expect(apiMocks.listRemoteDevices.mock.calls.length).toBe(devicesBeforeFocus + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("远程时 Codex / Claude Code 登录按钮提示", () => {
  const claudeAgent: AgentDto = {
    id: "claude-code",
    displayName: "Claude Code",
    vendor: "Anthropic",
    channel: "claude-sdk",
    enabled: true,
    status: "auth_required",
    reasonCode: "not_logged_in",
    detail: null,
    version: "2.1.0",
    verifiedVersion: "2.1.0",
    minVersion: "2.0.0",
    executablePath: "/usr/local/bin/claude",
    homepageUrl: "https://claude.ai",
    termsUrl: "https://anthropic.com/terms",
    effectiveSource: "agent_login",
    actions: [{ kind: "open_terminal_login", command: "claude login" }],
    capabilities: { streaming: true, approvalModes: ["ask"], supportsModelSelection: true, supportsReasoningEffort: false },
  };

  it("远程时 ChatGptAccountRow、AgentLoginRow、ReadinessCard 登录按钮旁显示「请在 Mac 上操作」，本机不显示", async () => {
    setHostname("127.0.0.1");
    let node = await renderStandalone(
      <>
        <ChatGptAccountRow />
        <AgentLoginRow agentId="claude-code" agent={claudeAgent} rechecking={false} onRecheck={vi.fn()} />
        <ReadinessCard agent={claudeAgent} onAgentChange={vi.fn()} onNavigate={vi.fn()} />
      </>,
    );
    expect(node.querySelector('[data-testid="model-chatgpt-remote-hint"]')).toBeNull();
    expect(node.querySelector('[data-testid="agent-login-remote-hint"]')).toBeNull();
    expect(node.querySelector('[data-testid="readiness-login-remote-hint"]')).toBeNull();

    await act(async () => standaloneRoot?.unmount());
    standaloneRoot = null;
    node.remove();
    standaloneNode = null;

    setHostname("su.example.com");
    node = await renderStandalone(
      <>
        <ChatGptAccountRow />
        <AgentLoginRow agentId="claude-code" agent={claudeAgent} rechecking={false} onRecheck={vi.fn()} />
        <ReadinessCard agent={claudeAgent} onAgentChange={vi.fn()} onNavigate={vi.fn()} />
      </>,
    );
    expect(node.querySelector('[data-testid="model-chatgpt-remote-hint"]')?.textContent).toBe("请在 Mac 上操作");
    expect(node.querySelector('[data-testid="agent-login-remote-hint"]')?.textContent).toBe("请在 Mac 上操作");
    expect(node.querySelector('[data-testid="readiness-login-remote-hint"]')?.textContent).toBe("请在 Mac 上操作");
  });
});

describe("访问密钥设置、配对提示与设备列表", () => {
  it("默认隐藏访问密钥，支持显示/隐藏、复制、重新生成确认、自定义校验与开关", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    apiMocks.getRemoteAccessKey.mockResolvedValue(makeKeyState({ key: "K9M2PX", enabled: true }));

    await openSection();

    // 默认遮掩为 ••••••，点显示后露明文
    expect(group().querySelector('[data-testid="remote-access-key-value"]')?.textContent).toBe("••••••");
    await click(group().querySelector('[data-testid="remote-access-key-reveal"]'));
    expect(group().querySelector('[data-testid="remote-access-key-value"]')?.textContent).toBe("K9M2PX");

    // 复制写入剪贴板
    await click(group().querySelector('[data-testid="remote-access-key-copy"]'));
    expect(writeText).toHaveBeenCalledWith("K9M2PX");

    // 重新生成先弹确认框，确认后调用 regenerate 并更新显示
    apiMocks.updateRemoteAccessKey.mockResolvedValueOnce(makeKeyState({ key: "N4R7VW", custom: false }));
    await click(group().querySelector('[data-testid="remote-access-key-regenerate"]'));
    const confirmDialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(confirmDialog?.textContent).toContain("重新生成访问密钥？");
    expect(apiMocks.updateRemoteAccessKey).not.toHaveBeenCalled();
    await click(buttonByText(confirmDialog!, "重新生成"));
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledWith({ action: "regenerate" });
    expect(group().querySelector('[data-testid="remote-access-key-value"]')?.textContent).toBe("N4R7VW");

    // 自定义：太短、缺字母、缺数字、超长均原地报错不发请求
    await click(group().querySelector('[data-testid="remote-access-key-custom"]'));
    const input = () => group().querySelector<HTMLInputElement>('[data-testid="remote-access-key-input"]');
    const save = () => group().querySelector('[data-testid="remote-access-key-save"]');

    await act(async () => setInputValue(input(), "ab12"));
    await click(save());
    expect(group().textContent).toContain("访问密钥至少需要 6 位字符");
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledTimes(1);

    await act(async () => setInputValue(input(), "123456"));
    await click(save());
    expect(group().textContent).toContain("访问密钥必须同时包含字母和数字");
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledTimes(1);

    await act(async () => setInputValue(input(), "ABCDEF"));
    await click(save());
    expect(group().textContent).toContain("访问密钥必须同时包含字母和数字");
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledTimes(1);

    // 合法自定义密钥保存成功
    apiMocks.updateRemoteAccessKey.mockResolvedValueOnce(makeKeyState({ key: "MYKEY99", custom: true }));
    await act(async () => setInputValue(input(), "my key 99"));
    await click(save());
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledWith({ action: "set", key: "MYKEY99" });
    expect(group().querySelector('[data-testid="remote-access-key-value"]')?.textContent).toBe("MYKEY99");

    // 切换「允许用访问密钥登录」开关
    apiMocks.updateRemoteAccessKey.mockResolvedValueOnce(makeKeyState({ key: "MYKEY99", enabled: false }));
    await click(group().querySelector('[data-testid="remote-access-key-toggle"]'));
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledWith({ action: "disable" });
  });

  it("暂停中显示「已暂停到 hh:mm」与「解除暂停」，点击后解除暂停", async () => {
    const until = new Date(2026, 11, 3, 14, 35, 0).toISOString();
    apiMocks.getRemoteAccessKey.mockResolvedValue(makeKeyState({ paused: { until } }));
    apiMocks.updateRemoteAccessKey.mockResolvedValueOnce(makeKeyState({ paused: null }));

    await openSection();

    const banner = group().querySelector('[data-testid="remote-access-key-paused"]');
    expect(banner?.textContent).toContain("已暂停到 14:35");
    await click(group().querySelector('[data-testid="remote-access-key-unpause"]'));
    expect(apiMocks.updateRemoteAccessKey).toHaveBeenCalledWith({ action: "unpause" });
    expect(group().querySelector('[data-testid="remote-access-key-paused"]')).toBeNull();
  });

  it("配对对话框显示访问密钥登录提示；设备列表显示「用访问密钥登录」与新活动动作", async () => {
    apiMocks.listRemoteDevices.mockResolvedValue(
      makeDevices({
        devices: [
          {
            id: "dev-key",
            name: "iPhone · Safari",
            pairedAt: "2026-12-03T10:00:00.000Z",
            pairedBy: { kind: "key" },
            lastUsedAt: new Date(Date.now() - 60_000).toISOString(),
            current: false,
          },
        ],
        activity: [
          {
            at: new Date(Date.now() - 30_000).toISOString(),
            deviceId: "dev-key",
            deviceName: "iPhone · Safari",
            action: "key_login",
            detail: "iPhone · Safari",
          },
          {
            at: new Date(Date.now() - 20_000).toISOString(),
            deviceId: "system",
            deviceName: "SuDuo",
            action: "key_login_paused",
            detail: null,
          },
        ],
      }),
    );

    await openSection();

    expect(group().querySelector('[data-testid="remote-access-device-list"]')?.textContent).toContain("用访问密钥登录");
    expect(group().querySelector('[data-testid="remote-access-activity-list"]')?.textContent).toContain("已暂停访问密钥登录 30 分钟");

    await click(group().querySelector('[data-testid="remote-access-pair-button"]'));
    await settle();
    const dialog = document.querySelector('[data-testid="remote-access-pair-dialog"]');
    expect(dialog?.querySelector('[data-testid="remote-access-pair-key-hint"]')?.textContent).toBe(
      "或在手机上打开 https://su.example.com，输入访问密钥",
    );
  });
});

describe("英文界面无中文残留", () => {
  it("切换到英文时整个远程访问分组不含中文字符", async () => {
    applyLocalePreference("en");
    await openSection();
    expect(group().textContent ?? "").not.toMatch(CJK);
    expect(group().textContent).toContain("Remote access");
    expect(group().textContent).toContain("Connected");
  });
});
