// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  requirementsSettings: vi.fn(),
  runDoctor: vi.fn(),
  listRequirementsProjects: vi.fn(),
  loginRequirements: vi.fn(),
  registerRequirements: vi.fn(),
  testRequirementsSettings: vi.fn(),
  updateRequirementsSettings: vi.fn(),
  createRequirementsProject: vi.fn(),
  saveRequirementsMapping: vi.fn(),
  listLocalAgents: vi.fn(),
  recheckAgent: vi.fn(),
  updateAgentSettings: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  ApiClientError: class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

import { AppErrorBoundary } from "../src/app/AppErrorBoundary.js";
import { BootFailure, BootSplash } from "../src/app/pages/BootScreens.js";
import { summarizeDoctor } from "../src/app/pages/doctor-summary.js";
import { LoginPage } from "../src/app/pages/LoginPage.js";
import { SetupPage, validateSetupSearch } from "../src/app/pages/SetupPage.js";
import { readSetupPending, recordMappingPending } from "../src/app/pages/setup-pending.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const user = { id: "u1", loginName: "sue", displayName: "Sue", createdAt: "2026-08-25T00:00:00.000Z" };
const signedIn = () => ({
  configured: true,
  baseUrl: "https://requirements.example.com",
  session: { user, expiresAt: "2026-10-28T00:00:00.000Z" },
  mappingCount: 0,
});

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
  return container;
}

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** 只挂登录页与首启向导的最小路由：真实的登录拦截由 app-shell 测试覆盖。 */
async function renderPage(path: string): Promise<HTMLDivElement> {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/login", component: LoginPage }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/setup",
      validateSearch: validateSetupSearch,
      component: SetupPage,
    }),
    createRoute({ getParentRoute: () => rootRoute, path: "/my", component: () => <div data-testid="my-stub" /> }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = await render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await settle();
  return node;
}

const buttons = (node: HTMLElement) => [...node.querySelectorAll("button")].map((button) => button.textContent);

beforeEach(() => {
  applyLocalePreference("en");
  apiMocks.requirementsSettings.mockResolvedValue({ ...signedIn(), session: null });
  apiMocks.runDoctor.mockResolvedValue({ status: "PASS", checks: [] });
  apiMocks.listRequirementsProjects.mockResolvedValue({ items: [], nextCursor: null });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
  vi.restoreAllMocks();
  applyLocalePreference("system");
  window.localStorage.clear();
});

describe("英文界面：登录页", () => {
  it("标题、服务地址与登录表单", async () => {
    const node = await renderPage("/login");
    expect(node.querySelector("main")?.getAttribute("aria-label")).toBe("Sign in to the requirements service");
    expect(node.querySelector("h1")?.textContent).toBe("Sign in to SuDuo");
    expect(node.textContent).toContain("Requirements service: https://requirements.example.com");
    expect(node.querySelector("a")?.textContent).toBe("Change");
    expect(node.querySelector("#requirements-login-name")?.getAttribute("placeholder")).toBe("e.g. alexchen");
    expect(buttons(node)).toContain("Create account");

    const submit = node.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.textContent).toBe("Sign in");
    await act(async () => submit?.click());
    expect(node.textContent).toContain("Enter your username");
    expect(node.textContent).toContain("Enter your password");
  });
});

const agentDto = (id: string, displayName: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  displayName,
  vendor: "v",
  channel: id === "codex" ? "codex-app-server" : id === "claude-code" ? "claude-sdk" : "acp",
  bundled: id === "codex",
  runtimeAvailable: true,
  enabled: true,
  status,
  reasonCode: status === "auth_required" ? "not_logged_in" : null,
  reasonDetail: null,
  version: null,
  minVersion: null,
  verifiedVersions: [],
  versionVerified: null,
  executablePath: null,
  actions: status === "not_installed" ? [{ kind: "copy_install_command", command: "npm i -g x" }] : [],
  capabilities: [],
  readOnlyCapable: true,
  homepageUrl: "https://x.test",
  termsUrl: null,
  checkedAt: 1,
  effectiveSource: "unknown",
  ...extra,
});

describe("英文界面：首启向导（A3：连接团队服务 → 选择 Agent → 完成接入 → 关联代码 → 完成）", () => {
  it("第 1 步：连接团队服务（没连上时填地址）", async () => {
    apiMocks.requirementsSettings.mockResolvedValue({ configured: false, baseUrl: null, session: null, mappingCount: 0 });
    const node = await renderPage("/setup");
    expect(node.textContent).toContain("Step 1 of 5");
    expect(node.querySelector("h2")?.textContent).toBe("Connect to your team's requirements service");
    expect(node.querySelector('ol[aria-label="Setup steps"]')?.textContent).toContain("Connect team service");
    expect(node.querySelector('ol[aria-label="Setup steps"]')?.textContent).not.toContain("Check local environment");
    expect(node.querySelector("input")?.getAttribute("placeholder")).toBe("e.g. http://192.168.1.10:4100");
    expect(buttons(node)).toEqual(expect.arrayContaining(["Test connection", "Next"]));
  });

  it("第 1 步含登录：连上了但没登录时显示地址（可更换）与登录表单；没登录不能跳到后面的步骤", async () => {
    const node = await renderPage("/setup?step=3");
    expect(node.textContent).toContain("Step 1 of 5");
    expect(node.querySelector('[data-testid="setup-service-connected"]')?.textContent).toContain("Connected to https://requirements.example.com");
    expect(node.querySelector("#requirements-login-name")).not.toBeNull();
    expect(buttons(node)).toContain("Change");
    const change = [...node.querySelectorAll("button")].find((button) => button.textContent === "Change");
    await act(async () => change?.click());
    expect(node.querySelector("input")?.getAttribute("placeholder")).toBe("e.g. http://192.168.1.10:4100");
    expect(buttons(node)).toContain("Cancel");
  });

  it("第 2 步：选择 Agent——默认勾上装好了的，选了不止一家可换默认；下一步记下选择并保存改过的默认", async () => {
    apiMocks.requirementsSettings.mockResolvedValue(signedIn());
    apiMocks.listLocalAgents.mockResolvedValue({
      defaultAgentId: "codex",
      agents: [agentDto("codex", "Codex", "ready"), agentDto("claude-code", "Claude Code", "auth_required"), agentDto("gemini", "Gemini CLI", "not_installed")],
    });
    apiMocks.updateAgentSettings.mockResolvedValue({ defaultAgentId: "claude-code", agents: [], globalConcurrency: 4 });
    const node = await renderPage("/setup?step=2");
    expect(node.textContent).toContain("Step 2 of 5");
    expect(node.querySelector("h2")?.textContent).toBe("Choose your AI agents");
    const rows = [...node.querySelectorAll('[data-testid="setup-agent"]')];
    expect(rows.map((row) => row.getAttribute("data-agent-id"))).toEqual(["codex", "claude-code", "gemini"]);
    const picks = rows.map((row) => row.querySelector('[data-testid="setup-agent-pick"]')?.getAttribute("data-state"));
    expect(picks).toEqual(["checked", "checked", "unchecked"]);
    expect(rows[2]?.textContent).toContain("Copy install command");
    expect(node.querySelector('[data-testid="setup-default-agent"]')?.textContent).toBe("Codex");
    await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="setup-agents-next"]')?.click());
    await settle();
    expect(JSON.parse(localStorage.getItem("suduo.setup.agents") ?? "null")).toEqual(["codex", "claude-code"]);
    // 默认没改：不写设置。
    expect(apiMocks.updateAgentSettings).not.toHaveBeenCalled();
    expect(node.textContent).toContain("Step 3 of 5");
  });

  it("第 3 步：完成接入——列出选了的；还没就绪的可以先跳过，留到「我的工作」（只记要盯的 Agent）", async () => {
    apiMocks.requirementsSettings.mockResolvedValue(signedIn());
    localStorage.setItem("suduo.setup.agents", JSON.stringify(["gemini", "opencode"]));
    apiMocks.listLocalAgents.mockResolvedValue({
      defaultAgentId: "codex",
      agents: [agentDto("codex", "Codex", "ready"), agentDto("gemini", "Gemini CLI", "auth_required"), agentDto("opencode", "OpenCode", "installed")],
    });
    const node = await renderPage("/setup?step=3");
    expect(node.querySelector("h2")?.textContent).toBe("Finish access for the agents you chose");
    const items = [...node.querySelectorAll('[data-testid="setup-access-agent"]')];
    expect(items.map((item) => item.getAttribute("data-agent-id"))).toEqual(["gemini", "opencode"]);
    // 需要登录的展开成提示卡（登录与自动检测）；装好了的收起。
    expect(items[0]?.querySelector('[data-testid="readiness-login"]')).not.toBeNull();
    expect(items[0]?.querySelector('[data-testid="readiness-proceed"]')).toBeNull();
    expect(items[1]?.textContent).toContain("Show access settings");
    const next = node.querySelector<HTMLButtonElement>('[data-testid="setup-access-next"]');
    expect(next?.textContent).toBe("Skip for now");
    await act(async () => next?.click());
    await settle();
    expect(readSetupPending()).toEqual([{ key: "agent", agentId: "gemini" }]);
    expect(node.textContent).toContain("Step 4 of 5");
  });

  it("第 5 步：完成页——没有就绪的 Agent 时明确告知与去处；本机环境一行汇总，没通过的留到「我的工作」", async () => {
    apiMocks.requirementsSettings.mockResolvedValue(signedIn());
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [agentDto("codex", "Codex", "auth_required")] });
    apiMocks.runDoctor.mockResolvedValue({
      status: "WARN",
      checks: [
        { id: "auth.credentials", name: "Codex · auth · auth.credentials", status: "fail", message: "no Codex credentials were found" },
        { id: "suduo.git", name: "Git", status: "warn", message: "git not found" },
      ],
    });
    const node = await renderPage("/setup?step=5");
    expect(node.textContent).toContain("Step 5 of 5");
    expect(node.querySelector("h2")?.textContent).toBe("Setup is done, but no agent is ready yet");
    expect(node.querySelector('[data-testid="setup-done-no-agent"]')?.textContent).toContain("Go to AI agent settings");
    const environment = node.querySelector('[data-testid="setup-done-environment"]');
    expect(environment?.getAttribute("data-status")).toBe("warn");
    expect(environment?.textContent).toContain("Local environment · Git: git not found");
    // 只针对 Codex 的模型、Key 检查不再出现在向导里。
    expect(node.textContent).not.toContain("Model service");
    expect(readSetupPending()).toEqual([{ key: "runtime" }]);
  });

  it("第 5 步：有就绪的 Agent、环境正常时一切就绪，不留提醒", async () => {
    apiMocks.requirementsSettings.mockResolvedValue(signedIn());
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [agentDto("codex", "Codex", "ready"), agentDto("opencode", "OpenCode", "installed")] });
    localStorage.setItem("suduo.setup.pending", JSON.stringify([{ key: "runtime" }]));
    const node = await renderPage("/setup?step=5");
    expect(node.querySelector("h2")?.textContent).toBe("You're all set");
    expect(node.querySelector('[data-testid="setup-done-agents"]')?.textContent).toBe("Agents ready to start: Codex; OpenCode");
    expect(node.querySelector('[data-testid="setup-done-environment"]')?.getAttribute("data-status")).toBe("ok");
    expect(readSetupPending()).toEqual([]);
  });

  it("路由认得 1–5 步，超出的不认", () => {
    expect(validateSetupSearch({ step: "5" })).toEqual({ step: 5 });
    expect(validateSetupSearch({ step: "6" })).toEqual({});
    expect(validateSetupSearch({ step: "0" })).toEqual({});
  });
});

describe("英文界面：启动与兜底", () => {
  it("启动中与连不上本机服务", async () => {
    const node = await render(
      <>
        <BootSplash />
        <BootFailure error={new TypeError("Failed to fetch")} onRetry={() => undefined} />
      </>,
    );
    expect(node.textContent).toContain("Starting SuDuo");
    expect(node.querySelector("h1")?.textContent).toBe("Can't reach the local SuDuo service");
    expect(buttons(node)).toEqual(["Retry"]);
  });

  it("顶层错误边界", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Broken(): ReactElement {
      throw new Error("boom");
    }
    const node = await render(
      <AppErrorBoundary>
        <Broken />
      </AppErrorBoundary>,
    );
    expect(node.querySelector("h1")?.textContent).toBe("Something went wrong and this page can't be shown");
    expect(buttons(node)).toEqual(["Reload", "Clear local cache and reload"]);
  });
});

describe("英文界面：非组件文字", () => {
  it("环境检查汇总按调用时的语言取文字，也可由调用方传入字典", () => {
    const failing = [{ id: "suduo.node", name: "Node.js", status: "fail", message: "needs 24.10.0" }];
    expect(summarizeDoctor(failing).find((item) => item.key === "runtime")).toMatchObject({
      title: "Local runtime",
      detail: "Node.js: needs 24.10.0",
    });
    expect(summarizeDoctor(failing, messagesFor("zh-CN")).find((item) => item.key === "runtime")).toMatchObject({
      title: "本机运行环境",
      detail: "Node.js：needs 24.10.0",
    });
  });

  it("首启待办只存要盯的事（不存当时的结论），旧版只针对 Codex 的项读的时候丢掉", () => {
    recordMappingPending(true);
    expect(JSON.parse(localStorage.getItem("suduo.setup.pending") ?? "null")).toEqual([{ key: "mapping" }]);
    localStorage.setItem(
      "suduo.setup.pending",
      JSON.stringify([{ key: "model", detail: "x" }, { key: "runtime", detail: "Node.js: old" }, { key: "agent", agentId: "Bad Id" }, { key: "agent", agentId: "gemini" }, { key: "mapping" }]),
    );
    expect(readSetupPending()).toEqual([{ key: "runtime" }, { key: "agent", agentId: "gemini" }, { key: "mapping" }]);
  });
});
