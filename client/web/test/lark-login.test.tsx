// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LarkConnectionDto, LarkLoginStatusDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  larkConnection: vi.fn(),
  startLarkLogin: vi.fn(),
  larkLoginStatus: vi.fn(),
  cancelLarkLogin: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => {
  class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { api: apiMocks, ApiClientError };
});
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { ApiClientError } from "../src/api/client.js";
import { LarkGate, larkGateState } from "../src/features/lark/LarkGate.js";
import { formatCountdown, LarkLoginDialog } from "../src/features/lark/LarkLoginDialog.js";
import { claimLarkReloginReminder, LarkReminder, resetLarkReminderForTest } from "../src/features/lark/LarkReminder.js";
import { larkAlert } from "../src/features/lark/connection.js";
import { applyLocalePreference } from "../src/i18n/locale.js";

/** 登录弹窗（需求 11.3）、LarkGate（需求 11.2）、登录过期的一次性提醒（11.2 提醒规则）。 */

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const URI = "https://accounts.larksuite.com/oauth/v1/device/verify?flow_id=Ab%2Fc%3D&user_code=KXQPM7TZM";

function status(patch: Partial<LarkLoginStatusDto>): LarkLoginStatusDto {
  return { loginId: "login-1", status: "pending", error: null, appErrorReason: null, detail: null, user: null, expiresAt: Date.now() + 600_000, retrying: false, ...patch };
}

function connection(patch: Partial<LarkConnectionDto> = {}): LarkConnectionDto {
  return {
    kind: "signed_in",
    app: { site: "lark", appId: "cli_x", appIdMasked: "cli_x", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_x" },
    user: { name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: null },
    authorizedAt: 1,
    accessExpiresAt: 2,
    refreshExpiresAt: 3,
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

let root: Root | null = null;
let node: HTMLDivElement | null = null;

async function render(element: ReactNode, withRouter = false, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })): Promise<HTMLDivElement> {
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  let tree = element;
  if (withRouter) {
    const rootRoute = createRootRoute({ component: () => <>{element}</> });
    const router = createRouter({
      routeTree: rootRoute.addChildren([createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null })]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    tree = <RouterProvider router={router} />;
  }
  await act(async () => root!.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>));
  await flush();
  return node;
}

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** 推进假时钟（轮询 2 秒一次、成功后 1.2 秒关闭）。 */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

const dialog = () => document.querySelector<HTMLElement>('[data-testid="lark-login-dialog"]');
const button = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  localStorage.clear();
  resetLarkReminderForTest();
  apiMocks.startLarkLogin.mockResolvedValue({ loginId: "login-1", userCode: "KXQPM7TZM", verificationUri: URI, expiresAt: Date.now() + 600_000 });
  apiMocks.larkLoginStatus.mockResolvedValue(status({}));
  apiMocks.cancelLarkLogin.mockResolvedValue(status({ status: "cancelled" }));
});

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount());
  node?.remove();
  root = null;
  node = null;
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  applyLocalePreference("system");
});

describe("登录弹窗", () => {
  it("授权页说应用没开通某些权限：「只申请基础权限登录」重开一次，只申请必需的权限（Lark 行评论 D5）", async () => {
    await render(<LarkLoginDialog open onOpenChange={() => undefined} />);
    expect(apiMocks.startLarkLogin).toHaveBeenLastCalledWith({});
    expect(dialog()?.textContent).toContain("授权页说应用没开通某些权限？");
    await act(async () => button("lark-login-basic-only")!.click());
    expect(apiMocks.startLarkLogin).toHaveBeenLastCalledWith({ restart: true, basicOnly: true });
  });

  it("打开就申请授权码：编号步骤、主要按钮「打开 Lark 授权页」点按时原样打开链接、大号授权码、倒计时、防钓鱼提示", async () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    await render(<LarkLoginDialog open onOpenChange={() => undefined} />);
    expect(apiMocks.startLarkLogin).toHaveBeenCalledWith({});
    const root = dialog()!;
    expect(root.textContent).toContain("用 Lark 登录");
    expect(root.querySelectorAll("ol > li")).toHaveLength(3);
    expect(button("lark-login-code")?.textContent).toBe("KXQPM7TZM");
    expect(button("lark-login-countdown")?.textContent).toContain("10:00 后失效");
    expect(button("lark-login-phishing")?.textContent).toContain("只授权你自己刚在 SuDuo 里发起的登录");
    // 不自动打开（会被浏览器当成弹窗拦截）；点按时才开，链接原样
    expect(open).not.toHaveBeenCalled();
    expect(button("lark-login-open")?.className).toContain("bg-primary");
    await act(async () => button("lark-login-open")!.click());
    expect(open).toHaveBeenCalledWith(URI, "_blank", "noopener,noreferrer");
    await advance(61_000);
    expect(button("lark-login-countdown")?.textContent).toContain("8:59 后失效");
    expect(formatCountdown(-5)).toBe("0:00");
  });

  it("每 2 秒查进度；成功显示「已登录为 X」，停一会儿后自动关闭并回调 onSignedIn", async () => {
    const onOpenChange = vi.fn();
    const onSignedIn = vi.fn();
    await render(<LarkLoginDialog open onOpenChange={onOpenChange} onSignedIn={onSignedIn} />);
    await advance(2_000);
    expect(apiMocks.larkLoginStatus).toHaveBeenCalledTimes(1);
    expect(apiMocks.larkLoginStatus).toHaveBeenCalledWith("login-1");
    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "succeeded", user: { name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: null } }));
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toBe("已登录为 Sue");
    expect(onSignedIn).not.toHaveBeenCalled();
    await advance(1_300);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSignedIn).toHaveBeenCalledWith({ name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: null });
    // 结束后不再查
    const calls = apiMocks.larkLoginStatus.mock.calls.length;
    await advance(6_000);
    expect(apiMocks.larkLoginStatus.mock.calls.length).toBe(calls);
  });

  it("拒绝 →「你在 Lark 里拒绝了授权」+ 重试；授权码失效 →「重新登录」；应用有问题给原因与怎么办", async () => {
    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "failed", error: "denied" }));
    await render(<LarkLoginDialog open onOpenChange={() => undefined} />);
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toBe("你在 Lark 里拒绝了授权。");
    expect(button("lark-login-retry")?.textContent).toBe("重试");

    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "failed", error: "expired" }));
    await act(async () => button("lark-login-retry")!.click());
    await flush();
    expect(apiMocks.startLarkLogin).toHaveBeenCalledTimes(2);
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toBe("授权码已失效。");
    expect(button("lark-login-retry")?.textContent).toBe("重新登录");

    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "failed", error: "app_error", appErrorReason: "not_available" }));
    await act(async () => button("lark-login-retry")!.click());
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toContain("你不在这个应用的可用范围里");
  });

  it("查进度 404（SuDuo 重启过）→「登录中断，请重新登录」；连不上 Lark 时显示正在重试", async () => {
    apiMocks.larkLoginStatus.mockResolvedValue(status({ retrying: true }));
    await render(<LarkLoginDialog open onOpenChange={() => undefined} />);
    await advance(2_000);
    expect(button("lark-login-retrying")?.textContent).toContain("暂时连不上 Lark");
    apiMocks.larkLoginStatus.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "gone"));
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toBe("登录中断，请重新登录。");
    expect(button("lark-login-retry")?.textContent).toBe("重新登录");
  });

  it("在「已登录为 X」时点关闭：马上关闭并回调 onSignedIn（接着原来的操作），之后自动关闭的计时不再回调（X7 复核 M2）", async () => {
    const onOpenChange = vi.fn();
    const onSignedIn = vi.fn();
    await render(<LarkLoginDialog open onOpenChange={onOpenChange} onSignedIn={onSignedIn} />);
    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "succeeded", user: { name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: null } }));
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toBe("已登录为 Sue");
    const close = Array.from(dialog()!.querySelectorAll("button")).find((element) => element.textContent === "关闭")!;
    await act(async () => close.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    await advance(2_000);
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    // 不是取消：不通知本机服务取消这次登录。
    expect(apiMocks.cancelLarkLogin).not.toHaveBeenCalled();
  });

  it("在另一个标签页里取消了这次登录：说明「已经取消了」+「重新登录」（不再一直转圈），点了重新申请授权码", async () => {
    await render(<LarkLoginDialog open onOpenChange={() => undefined} />);
    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "cancelled" }));
    await advance(2_000);
    expect(button("lark-login-result")?.dataset["result"]).toBe("cancelled");
    expect(button("lark-login-result")?.textContent).toContain("这次登录已经取消了");
    expect(dialog()!.textContent).not.toContain("正在向 Lark 申请授权码");
    expect(button("lark-login-retry")?.textContent).toBe("重新登录");
    await act(async () => button("lark-login-retry")!.click());
    await flush();
    expect(apiMocks.startLarkLogin).toHaveBeenCalledTimes(2);
  });

  it("登录成功：以 Lark 身份读到的一切（看板、行详情……）与提案预览整组重读，不只是连接状态（X7 复核 M3：可能换了账号）", async () => {
    const boardFn = vi.fn(async () => ({ who: "old" }));
    const previewFn = vi.fn(async () => ({ who: "old" }));
    const otherFn = vi.fn(async () => 1);
    function Readers() {
      useQuery({ queryKey: ["lark", "project", "proj-1", "board", null], queryFn: boardFn });
      useQuery({ queryKey: ["rooms", "proposal", "p-1", "preview"], queryFn: previewFn });
      useQuery({ queryKey: ["req", "project", "proj-1"], queryFn: otherFn });
      return null;
    }
    await render(
      <>
        <Readers />
        <LarkLoginDialog open onOpenChange={() => undefined} mode="switch" />
      </>,
    );
    expect(boardFn).toHaveBeenCalledTimes(1);
    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "succeeded", user: { name: "Other", avatarUrl: null, openId: "ou_2", tenantKey: null } }));
    await advance(2_000);
    // 「已登录为 X」显示着时先不重读（免得触发登录的那块先换成内容、把弹窗卸掉）；关上之后整组重读。
    expect(button("lark-login-result")?.textContent).toBe("已登录为 Other");
    expect(boardFn).toHaveBeenCalledTimes(1);
    await advance(1_300);
    expect(boardFn).toHaveBeenCalledTimes(2);
    expect(previewFn).toHaveBeenCalledTimes(2);
    expect(otherFn).toHaveBeenCalledTimes(1);
  });

  it("开始失败（如应用有问题）：说明原因 + 重试", async () => {
    apiMocks.startLarkLogin.mockRejectedValue(Object.assign(new Error("App ID 或 App Secret 不对"), { status: 400, code: "LARK_APP_ERROR" }));
    await render(<LarkLoginDialog open onOpenChange={() => undefined} />);
    expect(button("lark-login-result")?.textContent).toContain("没能开始登录：App ID 或 App Secret 不对");
    expect(button("lark-login-retry")).not.toBeNull();
  });

  it("取消：通知本机服务停止轮询并关闭", async () => {
    const onOpenChange = vi.fn();
    await render(<LarkLoginDialog open onOpenChange={onOpenChange} />);
    await act(async () => button("lark-login-cancel")!.click());
    await flush();
    expect(apiMocks.cancelLarkLogin).toHaveBeenCalledWith("login-1");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("换个账号：标题与提示（先在浏览器里切换账号；新账号成功前旧登录照常可用）；英文界面没有中文", async () => {
    applyLocalePreference("en");
    await render(<LarkLoginDialog open onOpenChange={() => undefined} mode="switch" />);
    const text = dialog()!.textContent ?? "";
    expect(text).toContain("Switch Lark account");
    expect(text).toContain("Your current sign-in keeps working until the new one succeeds.");
    expect(text).toContain("Expires in 10:00");
    expect(text).not.toMatch(CJK);
  });
});

describe("LarkGate", () => {
  it("状态推导：没设置 → setup；没登录 → login；需要重新登录 → relogin；应用有问题 → app_error；已登录 → ready（只列这个用途相关的缺失权限）", () => {
    expect(larkGateState(undefined, "board")).toEqual({ kind: "loading" });
    expect(larkGateState(connection({ kind: "no_app", app: null }), "board")).toEqual({ kind: "setup" });
    expect(larkGateState(connection({ kind: "signed_out" }), "board")).toEqual({ kind: "login" });
    expect(larkGateState(connection({ kind: "needs_relogin", reason: "revoked" }), "write")).toMatchObject({ kind: "relogin", reason: "revoked" });
    expect(larkGateState(connection({ kind: "app_error", reason: "app_disabled" }), "board")).toEqual({ kind: "app_error", reason: "app_disabled" });
    const missing = connection({ missingScopes: ["bitable:app", "wiki:wiki:readonly"] });
    expect(larkGateState(missing, "board")).toEqual({ kind: "ready", missing: ["bitable:app"] });
    expect(larkGateState(missing, "docs")).toEqual({ kind: "ready", missing: ["wiki:wiki:readonly"] });
    expect(larkGateState(missing, "generic")).toEqual({ kind: "ready", missing: [] });
    expect(larkAlert(connection({ kind: "no_app" }))).toBeNull();
    expect(larkAlert(missing)).toBe("warning");
    expect(larkAlert(connection({ kind: "app_error" }))).toBe("danger");
  });

  it("每种状态一个主要动作：去设置（链接到 设置 › Lark）、用 Lark 登录（就地弹窗）、重新登录；已登录显示内容，缺权限只提示不阻止", async () => {
    await render(<LarkGate connection={connection({ kind: "no_app", app: null })} purpose="board"><p data-testid="content">board</p></LarkGate>, true);
    expect(button("lark-gate")?.textContent).toContain("设置 Lark 后显示这张表");
    expect(button("lark-gate-action")?.getAttribute("href")).toBe("/settings/lark");
    expect(button("content")).toBeNull();
    await act(async () => root!.unmount());
    node?.remove();

    await render(<LarkGate connection={connection({ kind: "signed_out" })} purpose="write" variant="inline"><p data-testid="content">card</p></LarkGate>, true);
    expect(button("lark-gate")?.dataset["state"]).toBe("login");
    expect(button("lark-gate")?.textContent).toContain("登录 Lark 后写入");
    await act(async () => button("lark-gate-action")!.click());
    await flush();
    expect(dialog()).not.toBeNull();
    expect(apiMocks.startLarkLogin).toHaveBeenCalled();
    await act(async () => root!.unmount());
    node?.remove();

    await render(<LarkGate connection={connection({ kind: "needs_relogin", reason: "expired" })} purpose="board"><p data-testid="content">board</p></LarkGate>, true);
    expect(button("lark-gate")?.textContent).toContain("Lark 登录已过期");
    expect(button("lark-gate")?.textContent).toContain("太久没用");
    expect(button("lark-gate-action")?.textContent).toBe("重新登录");
    await act(async () => root!.unmount());
    node?.remove();

    await render(<LarkGate connection={connection({ missingScopes: ["bitable:app"] })} purpose="board"><p data-testid="content">board</p></LarkGate>, true);
    expect(button("content")?.textContent).toBe("board");
    expect(button("lark-gate-missing")?.textContent).toContain("缺少权限：多维表格读写");
    // 管理员开通后用同一个账号重新登录就拿到（需求 4.1；X7 复核 M4）：就地弹「重新登录 Lark」，不是「换个账号」。
    expect(button("lark-gate-missing")?.textContent).toContain("管理员开通后，重新登录即可拿到");
    await act(async () => button("lark-relogin-scopes")!.click());
    await flush();
    expect(dialog()?.textContent).toContain("重新登录 Lark");
    expect(dialog()?.textContent).not.toContain("先在浏览器里切到那个 Lark 账号");
  });

  it("没授予「保持登录」、登录过期：原因照实说（约 2 小时就过期），不说「太久没用」（X7 复核 L2）", async () => {
    await render(<LarkGate connection={connection({ kind: "needs_relogin", reason: "no_offline_access" })} purpose="board"><p>board</p></LarkGate>, true);
    expect(button("lark-gate")?.textContent).toContain("没有拿到「保持登录」权限，所以约 2 小时后就失效了");
    expect(button("lark-gate")?.textContent).not.toContain("太久没用");
  });
});

describe("LarkGate 就地登录", () => {
  it("登录成功后连接状态变成已登录：内容出现，弹窗仍显示「已登录为 X」后关闭，并回调 onSignedIn 继续原来的操作；之后不会自己再弹", async () => {
    const onSignedIn = vi.fn();
    const signedOut = connection({ kind: "signed_out", user: null });
    const gate = (value: LarkConnectionDto) => (
      <LarkGate connection={value} purpose="write" variant="inline" onSignedIn={onSignedIn}>
        <p data-testid="content">card</p>
      </LarkGate>
    );
    let setConnection: (value: LarkConnectionDto) => void = () => undefined;
    function Harness() {
      const [value, set] = useState(signedOut);
      setConnection = set;
      return gate(value);
    }
    await render(<Harness />, true);
    await act(async () => button("lark-gate-action")!.click());
    await flush();
    apiMocks.larkLoginStatus.mockResolvedValue(status({ status: "succeeded", user: { name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: null } }));
    await advance(2_000);
    expect(button("lark-login-result")?.textContent).toBe("已登录为 Sue");
    // 连接查询重取后变成已登录：Gate 换成内容
    await act(async () => setConnection(connection()));
    await flush();
    expect(button("content")?.textContent).toBe("card");
    await advance(1_300);
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });
});

describe("登录过期的一次性提醒", () => {
  it("同一次过期只提醒一次（本机记下，多个标签页、重启后都不重复）；新的一次再提醒", () => {
    expect(claimLarkReloginReminder(100)).toBe(true);
    expect(claimLarkReloginReminder(100)).toBe(false);
    resetLarkReminderForTest();
    // 另一个标签页 / 重启：内存里没有，但本机记着
    expect(claimLarkReloginReminder(100)).toBe(false);
    expect(claimLarkReloginReminder(200)).toBe(true);
  });

  it("LarkReminder：变成需要重新登录时右下角提醒「Lark 登录已过期 · 重新登录」，点了就地弹出登录", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "needs_relogin", reason: "expired", reloginSince: 500 }));
    await render(<LarkReminder />);
    // react-query 用定时器批量通知：推进假时钟让查询结果落到组件上。
    await advance(10);
    expect(toastMocks.warning).toHaveBeenCalledTimes(1);
    const [, options] = toastMocks.warning.mock.calls[0] as [unknown, { action: { label: string; onClick(): void } }];
    expect(options.action.label).toBe("重新登录");
    await act(async () => options.action.onClick());
    await flush();
    expect(dialog()?.textContent).toContain("重新登录 Lark");
    // 再挂一次（另一个页面 / 重启）：同一次过期不再提醒
    await act(async () => root!.unmount());
    node?.remove();
    await render(<LarkReminder />);
    await advance(10);
    expect(toastMocks.warning).toHaveBeenCalledTimes(1);
  });
});
