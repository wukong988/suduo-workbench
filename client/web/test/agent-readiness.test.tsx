// @vitest-environment jsdom

import type { AgentDto, EventEnvelope, JsonValue } from "@suduo/client-contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Agent 接入整合 A3：未就绪提示卡、登录后自动检测、时间线「去接入」（需求 4.5 / 4.10 / R7，技术设计 D-T8 / D-T9）。 */

const apiMocks = vi.hoisted(() => ({
  recheckAgent: vi.fn(),
  loginAgent: vi.fn(),
  startCodexLogin: vi.fn(),
  codexLoginStatus: vi.fn(),
  agentStatus: vi.fn(),
  agentFolderTrust: vi.fn(),
}));
vi.mock("../src/api/client.js", () => ({ api: apiMocks, ApiClientError: class ApiClientError extends Error {} }));

const { ReadinessCard } = await import("../src/features/agents/ReadinessCard.js");
const { LOGIN_WATCH_INTERVAL_MS, LOGIN_WATCH_LIMIT_MS } = await import("../src/features/agents/use-login-watch.js");
const { buildTimeline } = await import("../src/event-projection/timeline.js");
const { turnErrorNeedsAccess } = await import("../src/event-projection/shared.js");
const { TurnView } = await import("../src/features/sessions/stream/TurnView.js");
const { agentAccessTarget } = await import("../src/features/settings/sections.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, status: AgentDto["status"], extra: Partial<AgentDto> = {}): AgentDto => ({
  id,
  displayName: id === "codex" ? "Codex" : id === "claude-code" ? "Claude Code" : id === "gemini" ? "Gemini CLI" : id,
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
  actions: [],
  capabilities: [],
  readOnlyCapable: true,
  homepageUrl: "https://x.test",
  termsUrl: null,
  checkedAt: 1,
  effectiveSource: "unknown",
  ...extra,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
async function render(node: ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(node));
  await flush();
}
async function flush(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}
const q = (testId: string) => container?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;

beforeEach(() => {
  applyLocalePreference("zh-CN");
  apiMocks.agentFolderTrust.mockResolvedValue({ state: "not_applicable" });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
  vi.useRealTimers();
  applyLocalePreference("system");
});

describe("未就绪提示卡：原因 + 唯一主动作 + 「仍然开工」", () => {
  it("就绪、已安装不出卡", async () => {
    await render(<ReadinessCard agent={agent("codex", "ready")} onAgentChange={() => undefined} onNavigate={() => undefined} onProceed={() => undefined} />);
    expect(q("readiness-card")).toBeNull();
    await act(async () => root?.render(<ReadinessCard agent={agent("opencode", "installed")} onAgentChange={() => undefined} onNavigate={() => undefined} />));
    expect(q("readiness-card")).toBeNull();
  });

  it("没装：复制安装命令为主、可填路径；没有「仍然开工」", async () => {
    const navigate = vi.fn();
    const install = agent("claude-code", "not_installed", { actions: [{ kind: "copy_install_command", command: "curl -fsSL https://claude.ai/install.sh | bash" }] });
    await render(<ReadinessCard agent={install} onAgentChange={() => undefined} onNavigate={navigate} onProceed={() => undefined} />);
    expect(q("readiness-card")?.textContent).toContain("Claude Code 还没装好");
    expect(q("readiness-copy-install")?.getAttribute("data-variant")).toBe("primary");
    expect(q("readiness-proceed")).toBeNull();
    await act(async () => q("readiness-fill-path")?.click());
    expect(navigate).toHaveBeenCalledWith({ section: "agents", agentId: "claude-code", anchor: "agent-path" });
  });

  it("版本过低：复制升级命令，没有「仍然开工」", async () => {
    const old = agent("qwen-code", "version_unsupported", { minVersion: "0.20.0", version: "0.1.0", actions: [{ kind: "copy_install_command", command: "npm i -g q" }] });
    await render(<ReadinessCard agent={old} onAgentChange={() => undefined} onNavigate={() => undefined} onProceed={() => undefined} />);
    expect(q("readiness-card")?.textContent).toContain("需要 0.20.0 或更高，现在是 0.1.0");
    expect(q("readiness-copy-upgrade")).not.toBeNull();
    expect(q("readiness-proceed")).toBeNull();
  });

  it("需要登录：登录为主；Codex、Claude 另可「使用 SuDuo 保管的 Key」（去接入块）；给了 onProceed 才有「仍然开工」", async () => {
    const navigate = vi.fn();
    const proceed = vi.fn();
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={() => undefined} onNavigate={navigate} onProceed={proceed} />);
    expect(q("readiness-card")?.textContent).toContain("Claude Code 需要登录");
    expect(q("readiness-login")?.getAttribute("data-variant")).toBe("primary");
    await act(async () => q("readiness-use-key")?.click());
    expect(navigate).toHaveBeenCalledWith(agentAccessTarget("claude-code"));
    expect(agentAccessTarget("codex")).toEqual({ section: "agents", agentId: "codex", anchor: "codex-access" });
    await act(async () => q("readiness-proceed")?.click());
    expect(proceed).toHaveBeenCalledTimes(1);

    await act(async () => root?.render(<ReadinessCard agent={agent("gemini", "auth_required")} onAgentChange={() => undefined} onNavigate={navigate} />));
    expect(q("readiness-use-key")).toBeNull();
    expect(q("readiness-proceed")).toBeNull();
  });

  it("检测出错：重新检测为主、查看原因；显示当前生效的来源", async () => {
    const broken = agent("codex", "error", { reasonDetail: "spawn EACCES", effectiveSource: "subscription" });
    await render(<ReadinessCard agent={broken} onAgentChange={() => undefined} onNavigate={() => undefined} onProceed={() => undefined} />);
    expect(q("readiness-card")?.textContent).toContain("spawn EACCES");
    expect(q("readiness-recheck")?.getAttribute("data-variant")).toBe("primary");
    expect(q("readiness-view-reason")).not.toBeNull();
    expect(q("readiness-source")?.textContent).toBe("当前生效：订阅登录");
    expect(q("readiness-proceed")).not.toBeNull();
  });

  it("Gemini 目录信任：有把握没信任时提示与信任方法，没把握时只给静态说明，信任了不提示", async () => {
    apiMocks.agentFolderTrust.mockResolvedValue({ state: "untrusted" });
    await render(<ReadinessCard agent={agent("gemini", "installed")} onAgentChange={() => undefined} onNavigate={() => undefined} projectPath="/work/app" />);
    expect(apiMocks.agentFolderTrust).toHaveBeenCalledWith("gemini", "/work/app");
    expect(q("readiness-trust")?.getAttribute("data-trust")).toBe("untrusted");
    expect(q("readiness-trust")?.textContent).toContain("这个项目目录还没被 Gemini 信任，SuDuo 的工具会连不上");
    expect(q("readiness-trust")?.textContent).toContain("/permissions trust");

    apiMocks.agentFolderTrust.mockResolvedValue({ state: "unknown" });
    await act(async () => root?.render(<ReadinessCard agent={agent("gemini", "installed")} onAgentChange={() => undefined} onNavigate={() => undefined} projectPath="/work/other" />));
    await flush();
    expect(q("readiness-trust")?.getAttribute("data-trust")).toBe("unknown");

    apiMocks.agentFolderTrust.mockResolvedValue({ state: "trusted" });
    await act(async () => root?.render(<ReadinessCard agent={agent("gemini", "installed")} onAgentChange={() => undefined} onNavigate={() => undefined} projectPath="/work/trusted" />));
    await flush();
    expect(q("readiness-card")).toBeNull();
  });
});

describe("登录后自动检测：每 5 秒、最多 3 分钟（R7 / D-T9）", () => {
  it("终端登录：发起后每 5 秒重新检测，就绪即停并回报", async () => {
    vi.useFakeTimers();
    apiMocks.loginAgent.mockResolvedValue({ opened: true, command: "claude auth login" });
    apiMocks.recheckAgent.mockResolvedValueOnce(agent("claude-code", "auth_required")).mockResolvedValueOnce(agent("claude-code", "ready"));
    const changes: AgentDto[] = [];
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={(next) => changes.push(next)} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await flush();
    expect(apiMocks.loginAgent).toHaveBeenCalledWith("claude-code");
    expect(q("readiness-card")?.textContent).toContain("正在等待登录完成");
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS));
    await flush();
    expect(apiMocks.recheckAgent).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS));
    await flush();
    expect(apiMocks.recheckAgent).toHaveBeenCalledTimes(2);
    expect(changes.at(-1)?.status).toBe("ready");
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS * 3));
    expect(apiMocks.recheckAgent).toHaveBeenCalledTimes(2);
  });

  it("Codex：应用内发起 ChatGPT 登录并打开授权页；轮询服务端的登录状态（不重新检测、不起 app-server），3 分钟没等到停在「等待登录完成」", async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    apiMocks.startCodexLogin.mockResolvedValue({ loginId: "l1", authUrl: "https://auth.openai.com/x" });
    apiMocks.codexLoginStatus.mockResolvedValue({ status: "pending", error: null });
    await render(<ReadinessCard agent={agent("codex", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await flush();
    expect(open).toHaveBeenCalledWith("https://auth.openai.com/x", "_blank", "noopener,noreferrer");
    for (let tick = 0; tick <= LOGIN_WATCH_LIMIT_MS / LOGIN_WATCH_INTERVAL_MS; tick += 1) {
      await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS));
      await flush(2);
    }
    const calls = apiMocks.codexLoginStatus.mock.calls.length;
    expect(calls).toBe(LOGIN_WATCH_LIMIT_MS / LOGIN_WATCH_INTERVAL_MS);
    expect(apiMocks.codexLoginStatus).toHaveBeenCalledWith("l1");
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
    expect(q("readiness-card")?.textContent).toContain("等待登录完成：还没检测到登录");
    expect(q("readiness-recheck")?.getAttribute("data-variant")).toBe("primary");
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS * 4));
    expect(apiMocks.codexLoginStatus.mock.calls.length).toBe(calls);
  });

  it("Codex：登录成功后取一次状态（不强制重测），就绪即停", async () => {
    vi.useFakeTimers();
    vi.spyOn(window, "open").mockReturnValue(null);
    apiMocks.startCodexLogin.mockResolvedValue({ loginId: "l2", authUrl: "https://auth.openai.com/y" });
    apiMocks.codexLoginStatus.mockResolvedValueOnce({ status: "pending", error: null }).mockResolvedValueOnce({ status: "succeeded", error: null });
    apiMocks.agentStatus.mockResolvedValue(agent("codex", "ready", { effectiveSource: "subscription" }));
    const changes: AgentDto[] = [];
    await render(<ReadinessCard agent={agent("codex", "auth_required")} onAgentChange={(next) => changes.push(next)} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await flush();
    for (let tick = 0; tick < 3; tick += 1) {
      await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS));
      await flush(3);
    }
    expect(apiMocks.agentStatus).toHaveBeenCalledWith("codex");
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
    expect(changes.at(-1)).toMatchObject({ status: "ready", effectiveSource: "subscription" });
    expect(apiMocks.codexLoginStatus).toHaveBeenCalledTimes(2);
  });

  it("ACP：开工前看不出登录状态——登录后不轮询、不清掉「需要登录」、不说「已就绪」，提示登录好后点「重新检测」", async () => {
    vi.useFakeTimers();
    apiMocks.loginAgent.mockResolvedValue({ opened: true, command: "opencode auth login" });
    await render(<ReadinessCard agent={agent("opencode", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await flush();
    expect(q("readiness-card")?.textContent).toContain("opencode 要到开工时才说得出有没有登录");
    expect(q("readiness-recheck")?.getAttribute("data-variant")).toBe("primary");
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS * 6));
    await flush();
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
    expect(apiMocks.agentStatus).not.toHaveBeenCalled();
  });

  it("超时后经别的途径变就绪：卡按 Agent 现在的状态收起", async () => {
    vi.useFakeTimers();
    apiMocks.loginAgent.mockResolvedValue({ opened: true, command: "claude auth login" });
    apiMocks.recheckAgent.mockResolvedValue(agent("claude-code", "auth_required"));
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await flush();
    for (let tick = 0; tick <= LOGIN_WATCH_LIMIT_MS / LOGIN_WATCH_INTERVAL_MS; tick += 1) {
      await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS));
      await flush(2);
    }
    expect(q("readiness-card")?.textContent).toContain("等待登录完成");
    await act(async () => root?.render(<ReadinessCard agent={agent("claude-code", "ready")} onAgentChange={() => undefined} onNavigate={() => undefined} />));
    expect(q("readiness-card")).toBeNull();
    // 之后又要登录：卡按新状态说，不残留「等待登录完成」。
    await act(async () => root?.render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} />));
    expect(q("readiness-card")?.textContent).not.toContain("等待登录完成");
    expect(q("readiness-login")).not.toBeNull();
  });

  it("登录请求在途时卸载：回来后不再起定时器", async () => {
    vi.useFakeTimers();
    let resolveLogin: (value: { opened: boolean; command: string }) => void = () => undefined;
    apiMocks.loginAgent.mockImplementation(() => new Promise((resolve) => (resolveLogin = resolve)));
    apiMocks.recheckAgent.mockResolvedValue(agent("claude-code", "auth_required"));
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await act(async () => root?.unmount());
    root = null;
    await act(async () => resolveLogin({ opened: true, command: "claude auth login" }));
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS * 3));
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
  });

  it("同一张卡换了 Agent：上一家在途的登录不会给新的一家开检测，上一家的检测结果也不再回报", async () => {
    vi.useFakeTimers();
    let resolveLogin: (value: { opened: boolean; command: string }) => void = () => undefined;
    apiMocks.loginAgent.mockImplementation(() => new Promise((resolve) => (resolveLogin = resolve)));
    apiMocks.recheckAgent.mockResolvedValue(agent("claude-code", "ready"));
    const changes: AgentDto[] = [];
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={(next) => changes.push(next)} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await act(async () => root?.render(<ReadinessCard agent={agent("codex", "auth_required")} onAgentChange={(next) => changes.push(next)} onNavigate={() => undefined} />));
    await act(async () => resolveLogin({ opened: true, command: "claude auth login" }));
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS * 3));
    await flush();
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
    expect(q("readiness-card")?.textContent).not.toContain("正在等待登录完成");
  });

  it("「仍然开工」在开工进行中不可点", async () => {
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} onProceed={() => undefined} proceedDisabled />);
    expect((q("readiness-proceed") as HTMLButtonElement | null)?.disabled).toBe(true);
  });

  it("离开（卸载）就不再检测", async () => {
    vi.useFakeTimers();
    apiMocks.loginAgent.mockResolvedValue({ opened: true, command: "claude auth login" });
    apiMocks.recheckAgent.mockResolvedValue(agent("claude-code", "auth_required"));
    await render(<ReadinessCard agent={agent("claude-code", "auth_required")} onAgentChange={() => undefined} onNavigate={() => undefined} />);
    await act(async () => q("readiness-login")?.click());
    await flush();
    await act(async () => root?.unmount());
    root = null;
    await act(async () => vi.advanceTimersByTime(LOGIN_WATCH_INTERVAL_MS * 3));
    expect(apiMocks.recheckAgent).not.toHaveBeenCalled();
  });
});

describe("第一个回合认证失败：时间线错误旁「去接入」（需求 4.10）", () => {
  const zh = messagesFor("zh-CN");
  const envelope = (seq: number, type: string, payload: JsonValue): EventEnvelope<string, JsonValue> => ({
    schemaVersion: 1,
    seq,
    eventId: `evt-${String(seq)}`,
    sessionId: "s1",
    source: "runtime:claude-code",
    type,
    payload,
    threadRef: { runtimeId: "claude-code", runtimeKind: "claude-sdk", threadId: "t1" },
    turnRef: { threadId: "t1", turnId: "T1" },
    ts: 1_700_000_000_000 + seq,
  } as EventEnvelope<string, JsonValue>);

  it("没登录、401 认作接入问题；限流等不是", () => {
    expect(turnErrorNeedsAccess({}, "Not logged in · Please run /login")).toBe(true);
    expect(turnErrorNeedsAccess({ codexErrorInfo: "unauthorized" }, "")).toBe(true);
    expect(turnErrorNeedsAccess({ codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } } }, "")).toBe(true);
    expect(turnErrorNeedsAccess({ message: "429 Too Many Requests" }, "")).toBe(false);
    expect(turnErrorNeedsAccess({ codexErrorInfo: "contextWindowExceeded" }, "")).toBe(false);
  });

  it("失败的回合带上 access；错误卡上有「去接入」", async () => {
    const { timeline } = buildTimeline(
      [envelope(1, "turn.started", {}), envelope(2, "turn.completed", { turn: { id: "T1", status: "failed", error: null }, message: "Not logged in · Please run /login" })],
      [],
      new Map(),
      zh,
    );
    const turn = timeline.find((entry) => entry.kind === "turn");
    expect(turn?.kind === "turn" ? turn.turn.error : null).toMatchObject({ access: true });
    const openAccess = vi.fn();
    await render(turn?.kind === "turn" ? <TurnView turn={turn.turn} now={Date.now()} actions={{ onOpenAccess: openAccess }} /> : null);
    expect(q("turn-error")?.textContent).toContain(zh.timeline.error.turn.notLoggedIn.text);
    await act(async () => q("turn-error-open-access")?.click());
    expect(openAccess).toHaveBeenCalledTimes(1);
  });
});
