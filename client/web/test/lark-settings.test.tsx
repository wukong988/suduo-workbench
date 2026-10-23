// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LarkConnectionDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  agentSettings: vi.fn(),
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  getSettings: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  modelProvider: vi.fn(),
  requirementsSettings: vi.fn(),
  larkConnection: vi.fn(),
  putLarkApp: vi.fn(),
  deleteLarkApp: vi.fn(),
  startLarkLogin: vi.fn(),
  larkLoginStatus: vi.fn(),
  cancelLarkLogin: vi.fn(),
  larkLogout: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => ({ api: apiMocks, ApiClientError: class extends Error {} }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { applyLocalePreference } from "../src/i18n/locale.js";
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

/** 设置 › 能力 › Lark（需求看板接入 Lark X2；需求 11.2、11.3 线框）：各状态、三步引导、提醒点、英文界面。 */

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const APP = { site: "lark" as const, appId: "cli_a1b2c3d4e5f6", appIdMasked: "cli_••••e5f6", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_a1b2c3d4e5f6" };
const USER = { name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: "t1" };

function connection(patch: Partial<LarkConnectionDto> = {}): LarkConnectionDto {
  return {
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
    ...patch,
  };
}

const SIGNED_IN = connection({
  kind: "signed_in",
  app: APP,
  user: USER,
  authorizedAt: Date.UTC(2026, 9, 17, 4),
  accessExpiresAt: Date.UTC(2026, 9, 17, 6),
  refreshExpiresAt: Date.UTC(2026, 9, 24, 4),
  grantedScopes: ["offline_access", "bitable:app", "docx:document:readonly"],
  missingScopes: ["wiki:wiki:readonly"],
});

let harness: SettingsHarness | null = null;

async function open(path = "/settings/lark"): Promise<SettingsHarness> {
  harness = await renderSettings(path);
  await settle();
  return harness;
}

const group = () => document.querySelector<HTMLElement>('[data-testid="settings-group-lark"]')!;
const navDot = () => document.querySelector<HTMLElement>('[data-testid="settings-nav-lark"] [data-alert]');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  apiMocks.codexModels.mockResolvedValue({ models: [], items: [] });
  apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
  apiMocks.getSettings.mockResolvedValue(localSettings());
  apiMocks.listMcpServers.mockResolvedValue({ items: [], statusAvailable: true });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
  apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings());
  apiMocks.startLarkLogin.mockResolvedValue({ loginId: "login-1", userCode: "KXQPM7TZM", verificationUri: "https://accounts.larksuite.com/oauth/v1/device/verify?flow=1", expiresAt: Date.now() + 600_000 });
  apiMocks.larkLoginStatus.mockResolvedValue({ loginId: "login-1", status: "pending", error: null, appErrorReason: null, detail: null, user: null, expiresAt: Date.now() + 600_000, retrying: false });
  apiMocks.cancelLarkLogin.mockResolvedValue({});
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(async () => {
  await harness?.unmount();
  harness = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  applyLocalePreference("system");
});

describe("设置 › Lark", () => {
  it("在「能力」分组里，排在「我的能力」之后；未设置应用不带提醒点", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection());
    await open();
    const nav = [...document.querySelectorAll<HTMLElement>("[data-settings-nav]")].map((item) => item.dataset["testid"]);
    expect(nav.indexOf("settings-nav-lark")).toBe(nav.indexOf("settings-nav-capabilities") + 1);
    expect(navDot()).toBeNull();
    expect(group().textContent).toContain("未设置");
  });

  it("未设置应用：三步引导（权限清单可复制、站点单选 + App ID + App Secret、不需要登记回调地址）；保存后直接弹出登录", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection());
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await open();
    const setup = document.querySelector<HTMLElement>('[data-testid="lark-setup"]')!;
    expect(setup.textContent).toContain("连接 Lark 要先有一个团队的 Lark 自建应用");
    expect([...setup.querySelectorAll("[data-scope]")].map((item) => item.getAttribute("data-scope"))).toEqual([
      "offline_access",
      "bitable:app",
      "docx:document:readonly",
      "wiki:wiki:readonly",
      // 可选的评论权限（Lark 行评论需求 D5）也列出来，便于管理员一起开通。
      "docs:document.comment:read",
      "docs:document.comment:create",
      "contact:user.basic_profile:readonly",
    ]);
    expect(setup.textContent).toContain("保持登录");
    expect(setup.textContent).toContain("查看评论（可选）");
    expect(setup.textContent).toContain("不需要在开发者后台登记回调地址。");
    expect(setup.querySelector<HTMLAnchorElement>('a[href="https://open.larksuite.com/app"]')).not.toBeNull();
    await click(setup.querySelector('[data-testid="lark-copy-scopes"]'));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("wiki:wiki:readonly"));
    // 只有一个主要按钮：保存
    expect(setup.querySelectorAll('[data-slot="button"].bg-primary, button.bg-primary')).toHaveLength(1);

    // 没填就保存：在原位说明
    await click(setup.querySelector('[data-testid="lark-app-save"]'));
    expect(apiMocks.putLarkApp).not.toHaveBeenCalled();
    expect(setup.textContent).toContain("请填写 App ID");
    expect(setup.textContent).toContain("请填写 App Secret");

    await click(setup.querySelector('[data-testid="lark-site-feishu"]'));
    await act(async () => setInputValue(setup.querySelector('[data-testid="lark-app-id"]'), " cli_new "));
    await act(async () => setInputValue(setup.querySelector('[data-testid="lark-app-secret"]'), "sec-123"));
    apiMocks.putLarkApp.mockResolvedValue(connection({ kind: "signed_out", app: { ...APP, site: "feishu", appId: "cli_new" } }));
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "signed_out", app: { ...APP, site: "feishu", appId: "cli_new" } }));
    await click(setup.querySelector('[data-testid="lark-app-save"]'));
    expect(apiMocks.putLarkApp).toHaveBeenCalledWith({ site: "feishu", appId: "cli_new", appSecret: "sec-123" });
    await settle();
    expect(document.querySelector('[data-testid="lark-login-dialog"]')).not.toBeNull();
    expect(apiMocks.startLarkLogin).toHaveBeenCalled();
  });

  it("未登录：唯一的主要按钮「用 Lark 登录」打开登录弹窗；应用一行显示 App ID 掩码与站点", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "signed_out", app: APP }));
    await open();
    const root = group();
    expect(root.textContent).toContain("还没登录");
    // App ID（等宽）与站点（正常字体）是两项，各自不在词中间折行。
    expect(root.querySelector('[data-testid="lark-app-id"]')?.textContent).toBe("App IDcli_••••e5f6");
    expect(root.querySelector('[data-testid="lark-app-id"] code')?.className).toContain("font-mono");
    expect(root.querySelector('[data-testid="lark-app-site"]')?.textContent).toBe("站点Lark 国际版");
    expect(root.querySelector('[data-testid="lark-app-site"]')?.className).toContain("whitespace-nowrap");
    expect(root.querySelector('[data-testid="lark-scopes"]')).not.toBeNull();
    await click(root.querySelector('[data-testid="lark-sign-in"]'));
    expect(apiMocks.startLarkLogin).toHaveBeenCalledWith({});
    const dialog = document.querySelector<HTMLElement>('[data-testid="lark-login-dialog"]')!;
    expect(dialog.querySelector('[data-testid="lark-login-code"]')?.textContent).toBe("KXQPM7TZM");
  });

  it("已登录：账号（名字、站点、授权时间、自动续期）、权限 ✓ / !（缺的说明影响与开发者后台）、换个账号与退出登录；缺权限时带提醒点", async () => {
    apiMocks.larkConnection.mockResolvedValue(SIGNED_IN);
    apiMocks.larkLogout.mockResolvedValue({ revoked: false });
    await open();
    const root = group();
    expect(root.querySelector('[data-testid="lark-identity"]')?.textContent).toContain("Sue · Lark 国际版");
    expect(root.querySelector('[data-testid="lark-identity"]')?.textContent).toContain("自动续期中");
    const scopes = [...root.querySelectorAll<HTMLElement>("[data-scope]")].map((item) => [item.dataset["scope"], item.dataset["missing"]]);
    expect(scopes).toEqual([
      ["offline_access", "false"],
      ["bitable:app", "false"],
      ["docx:document:readonly", "false"],
      ["wiki:wiki:readonly", "true"],
      ["docs:document.comment:read", "false"],
      ["docs:document.comment:create", "false"],
      ["contact:user.basic_profile:readonly", "false"],
    ]);
    expect(root.textContent).toContain("缺「知识库读取」：知识库里的文档读不了");
    expect(root.textContent).toContain("管理员开通后，重新登录以获得新权限。");
    expect(root.querySelector<HTMLAnchorElement>('[data-testid="lark-open-console"]')?.getAttribute("href")).toBe(APP.consoleUrl);
    expect(navDot()?.dataset["alert"]).toBe("warning");

    await click(root.querySelector('[data-testid="lark-sign-out"]'));
    await click(buttonByText(document.querySelector('[data-testid="confirm-dialog"]')!, "退出登录"));
    expect(apiMocks.larkLogout).toHaveBeenCalled();
    // 撤销没成功：告知「已在本机退出」与去哪里移除
    expect(toastMocks.warning).toHaveBeenCalled();

    await click(root.querySelector('[data-testid="lark-switch"]'));
    expect(document.querySelector('[data-testid="lark-login-dialog"]')?.textContent).toContain("换个 Lark 账号");
  });

  it("只缺可选的评论权限：清单里标出并说明影响，但「已登录」不变黄、设置导航不带提醒点（Lark 行评论需求 D5）", async () => {
    apiMocks.larkConnection.mockResolvedValue({
      ...SIGNED_IN,
      grantedScopes: ["offline_access", "bitable:app", "docx:document:readonly", "wiki:wiki:readonly"],
      missingScopes: ["docs:document.comment:read", "docs:document.comment:create", "contact:user.basic_profile:readonly"],
    });
    await open();
    const root = group();
    const missing = [...root.querySelectorAll<HTMLElement>('[data-scope][data-missing="true"]')].map((item) => item.dataset["scope"]);
    expect(missing).toEqual(["docs:document.comment:read", "docs:document.comment:create", "contact:user.basic_profile:readonly"]);
    expect(root.textContent).toContain("缺「查看评论」：看不到 Lark 行的评论");
    expect(root.querySelector('[data-testid="lark-relogin-scopes"]')).not.toBeNull();
    expect(navDot()).toBeNull();
  });

  it("退出登录后，以 Lark 身份读到的一切（看板、行详情、提案预览……）整组重读，不只是连接状态（X7 复核 M3）", async () => {
    apiMocks.larkConnection.mockResolvedValue(SIGNED_IN);
    apiMocks.larkLogout.mockResolvedValue({ revoked: true });
    const opened = await open();
    const invalidate = vi.spyOn(opened.queryClient, "invalidateQueries");
    await click(group().querySelector('[data-testid="lark-sign-out"]'));
    await click(buttonByText(document.querySelector('[data-testid="confirm-dialog"]')!, "退出登录"));
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey?: unknown } | undefined)?.queryKey));
    expect(keys).toContain(JSON.stringify(["lark"]));
    expect(keys).toContain(JSON.stringify(["rooms", "proposal"]));
  });

  it("缺权限：权限一行有「重新登录」（管理员开通后用同一个账号重新登录即可拿到），打开的是「重新登录 Lark」，不是「换个账号」（X7 复核 M4）", async () => {
    apiMocks.larkConnection.mockResolvedValue(SIGNED_IN);
    await open();
    const root = group();
    const relogin = root.querySelector<HTMLElement>('[data-testid="lark-relogin-scopes"]');
    expect(relogin?.textContent).toBe("重新登录");
    await click(relogin);
    const dialog = document.querySelector('[data-testid="lark-login-dialog"]')!;
    expect(dialog.textContent).toContain("重新登录 Lark");
    expect(dialog.textContent).not.toContain("换个 Lark 账号");
  });

  it("需要重新登录：原因 + 上次的账号 +「重新登录」，带提醒点", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection({ ...SIGNED_IN, kind: "needs_relogin", reason: "expired", reloginSince: 1, missingScopes: [] }));
    await open();
    const banner = document.querySelector<HTMLElement>('[data-testid="lark-relogin-banner"]')!;
    expect(banner.textContent).toContain("Lark 登录已过期");
    expect(banner.textContent).toContain("上次登录的是 Sue。");
    expect(banner.textContent).toContain("太久没用（超过 7 天）");
    expect(navDot()?.dataset["alert"]).toBe("warning");
    await click(document.querySelector('[data-testid="lark-relogin"]'));
    expect(document.querySelector('[data-testid="lark-login-dialog"]')?.textContent).toContain("重新登录 Lark");
  });

  it("应用有问题：原因 + 怎么办；填错的给「修改」，要管理员处理的给「打开开发者后台」；红色提醒点", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "app_error", app: APP, reason: "invalid_secret" }));
    await open();
    expect(document.querySelector('[data-testid="lark-app-error"]')?.textContent).toContain("应用有问题：App ID 或 App Secret 不对");
    expect(navDot()?.dataset["alert"]).toBe("danger");
    await click(document.querySelector('[data-testid="lark-fix"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="lark-edit-app"]')!;
    expect(form.querySelector<HTMLInputElement>('[data-testid="lark-app-id"]')?.value).toBe(APP.appId);
    // App Secret 不回显：留空表示不改
    expect(form.querySelector<HTMLInputElement>('[data-testid="lark-app-secret"]')?.value).toBe("");
    await act(async () => setInputValue(form.querySelector('[data-testid="lark-app-secret"]'), "reset-secret"));
    apiMocks.putLarkApp.mockResolvedValue(SIGNED_IN);
    await click(form.querySelector('[data-testid="lark-edit-save"]'));
    expect(apiMocks.putLarkApp).toHaveBeenCalledWith({ site: "lark", appId: APP.appId, appSecret: "reset-secret" });
    expect(document.querySelector('[data-testid="lark-edit-app"]')).toBeNull();

    await harness?.unmount();
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "app_error", app: APP, user: USER, reason: "refresh_disabled" }));
    await open();
    expect(document.querySelector('[data-testid="lark-app-error"]')?.textContent).toContain("没有开启「刷新登录」");
    expect(document.querySelector<HTMLAnchorElement>('a[data-testid="lark-fix"]')?.getAttribute("href")).toBe(APP.consoleUrl);
  });

  it("修改应用：换了 App ID 时提示会先退出", async () => {
    apiMocks.larkConnection.mockResolvedValue({ ...SIGNED_IN, missingScopes: [] });
    await open();
    expect(navDot()).toBeNull();
    await click(document.querySelector('[data-testid="lark-app-edit"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="lark-edit-app"]')!;
    expect(form.textContent).not.toContain("会先退出");
    await act(async () => setInputValue(form.querySelector('[data-testid="lark-app-id"]'), "cli_other"));
    expect(document.querySelector('[data-testid="lark-edit-app"]')?.textContent).toContain("换了 App ID 或站点，会先退出当前的 Lark 登录");
  });

  it("代理只配了 SOCKS、登录信息写盘失败、有登录在进行中：都在页面上说明", async () => {
    apiMocks.larkConnection.mockResolvedValue({
      ...SIGNED_IN,
      proxyNote: "socks_unsupported",
      saveFailed: true,
      pendingLogin: { loginId: "login-1", userCode: "KXQPM7TZM", verificationUri: "https://x.test", expiresAt: Date.now() + 60_000 },
    });
    await open();
    expect(document.querySelector('[data-testid="lark-proxy-note"]')?.textContent).toContain("SOCKS");
    expect(document.querySelector('[data-testid="lark-save-failed"]')).not.toBeNull();
    await click(buttonByText(document.querySelector('[data-testid="lark-pending-login"]')!, "继续登录"));
    expect(document.querySelector('[data-testid="lark-login-dialog"]')).not.toBeNull();
  });

  it("英文界面：各状态没有中文", async () => {
    applyLocalePreference("en");
    for (const state of [
      connection(),
      connection({ kind: "signed_out", app: APP }),
      SIGNED_IN,
      connection({ ...SIGNED_IN, kind: "needs_relogin", reason: "revoked", reloginSince: 1 }),
      connection({ kind: "app_error", app: APP, reason: "not_available" }),
    ]) {
      apiMocks.larkConnection.mockResolvedValue(state);
      await open();
      const text = group().textContent ?? "";
      expect(text, state.kind).not.toMatch(CJK);
      expect(text.length).toBeGreaterThan(40);
      await harness?.unmount();
      harness = null;
    }
    apiMocks.larkConnection.mockResolvedValue(SIGNED_IN);
    await open();
    expect(group().textContent).toContain("Without “Read wiki”, docs in the wiki can't be read");
    expect(group().textContent).toContain("Sue · Lark (international)");
  });
});
