// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentDto as LocalAgentDto, LocalAgentStateDto } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, ME, room, share, shareRequest, WANG, ZHANG } from "./fixtures/rooms.js";

const apiMocks = vi.hoisted(() => ({
  addAgentKind: vi.fn(),
  removeAgentKind: vi.fn(),
  closeAgentShare: vi.fn(),
  getSelfAgent: vi.fn(),
  listAgents: vi.fn(),
  listLocalAgents: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRoomShares: vi.fn(),
  listShareRequests: vi.fn(),
  openAgentShare: vi.fn(),
  requestAgentShare: vi.fn(),
  requirementsSettings: vi.fn(),
  resolveShareRequest: vi.fn(),
  testRequirementsSettings: vi.fn(),
}));
vi.mock("../src/api/client.js", () => ({ api: apiMocks, ApiClientError: class ApiClientError extends Error {} }));

const { TooltipProvider } = await import("@/components/ui/tooltip");
const { ShareAgentPanel } = await import("../src/features/rooms/components/ShareAgentPanel.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let client: QueryClient;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

const myAgent = agent({ id: "agent-me", owner: ME, deviceName: "MacBook Air", label: "李娜 的 Codex · MacBook Air" });
const ready = (patch: Partial<LocalAgentStateDto> = {}): LocalAgentStateDto => ({
  status: "ready",
  agent: myAgent,
  message: null,
  activeRun: null,
  queuedRuns: 0,
  ...patch,
});

async function settle(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ShareAgentPanel room={room()} meId={ME.id} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  return container;
}

/** 本机 Agent 配置表里的一家（`GET /api/v1/agents`）。 */
const localAgent = (id: string, displayName: string, patch: Partial<LocalAgentDto> = {}): LocalAgentDto => ({
  id,
  displayName,
  vendor: "v",
  channel: "acp",
  bundled: false,
  runtimeAvailable: true,
  enabled: true,
  status: "ready",
  reasonCode: null,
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
  checkedAt: null,
  ...patch,
});

/** 云端声明支持多种 Agent（`agent_kinds_v2`）。 */
function cloudSupportsAgentKinds(): void {
  apiMocks.requirementsSettings.mockResolvedValue({ configured: true, baseUrl: "http://cloud.test", session: { user: ME } });
  apiMocks.testRequirementsSettings.mockResolvedValue({ baseUrl: "http://cloud.test", reachable: true, message: "", version: "0.11.0", features: ["agent_kinds_v2"] });
}

const q = (node: ParentNode, id: string) => node.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (node: ParentNode, text: string) => [...node.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
async function openMenu(trigger: Element | null): Promise<void> {
  if (trigger === null) throw new Error("menu trigger not found");
  await act(async () => {
    (trigger as HTMLElement).focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle(2);
}
/** 时长分段里选中的那一档。 */
const selectedDuration = (node: ParentNode) => q(node, "share-duration")?.querySelector('[data-state="on"]')?.textContent?.trim();

async function rerender() {
  await act(async () => root?.unmount());
  container?.remove();
  return render();
}

beforeEach(() => {
  localStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiMocks.getSelfAgent.mockResolvedValue(ready());
  apiMocks.listAgents.mockResolvedValue({ items: [agent(), agent({ id: "agent-zhang", owner: ZHANG, label: "小张 的 Codex · ThinkPad", online: false }), myAgent] });
  apiMocks.listRoomShares.mockResolvedValue({ items: [share()] });
  apiMocks.listShareRequests.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [{ remoteProjectId: "p1", localProjectId: "l1", rootPath: "/code/p1", localProjectName: "p1", lastValidatedAt: 0 }] });
  apiMocks.openAgentShare.mockResolvedValue(share({ id: "share-me", agent: myAgent }));
  apiMocks.closeAgentShare.mockResolvedValue({});
  apiMocks.requestAgentShare.mockResolvedValue(shareRequest());
  apiMocks.resolveShareRequest.mockResolvedValue({});
  apiMocks.requirementsSettings.mockResolvedValue({ configured: false });
  apiMocks.listLocalAgents.mockResolvedValue({
    defaultAgentId: "codex",
    agents: [
      localAgent("codex", "Codex", { channel: "codex" }),
      localAgent("claude-code", "Claude Code", { channel: "claude" }),
      localAgent("gemini", "Gemini CLI", { status: "auth_required" }),
      localAgent("opencode", "OpenCode", { enabled: false, roomShareable: false }),
      localAgent("cursor", "Cursor CLI", { readOnlyCapable: false }),
    ],
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
});

describe("共享 Agent 面板", () => {
  it("本机 Agent 没登记：说明原因，不给开关", async () => {
    apiMocks.getSelfAgent.mockResolvedValue({ status: "unregistered", agent: null, message: "还没登录需求服务", activeRun: null, queuedRuns: 0 });
    const node = await render();
    expect(q(node, "my-agent-unavailable")?.textContent).toContain("还没登录需求服务");
    expect(q(node, "my-agent-switch")).toBeNull();
  });

  it("共享开关带本机边界的提示：读屏经 aria-describedby 读到，说清能读本机文件、能访问本机服务", async () => {
    const node = await render();
    const switchControl = q(node, "my-agent-switch");
    const describedBy = switchControl?.getAttribute("aria-describedby") ?? "";
    expect(describedBy).not.toBe("");
    const tip = document.getElementById(describedBy)?.textContent ?? "";
    expect(tip).toContain("能读到你电脑上的文件");
    // ADR-0026：SuDuo 的数据目录、Agent 的登录文件与会话记录除外；连得到本机端口但没有口令调不动接口。
    expect(tip).toContain("SuDuo 的数据目录、Agent 的登录文件与会话记录除外");
    expect(tip).toContain("没有口令调不动 SuDuo 的接口");
  });

  it("打开开关按选的时长共享；「今天」带浏览器本地当天结束时刻", async () => {
    const node = await render();
    const switchControl = q(node, "my-agent-switch");
    expect(switchControl?.getAttribute("aria-checked")).toBe("false");
    await act(async () => switchControl?.click());
    await settle(2);
    expect(apiMocks.openAgentShare).toHaveBeenCalledWith("room-1", expect.objectContaining({ agentId: "agent-me", duration: "today", expiresAt: expect.any(String) }));
    const expiresAt = new Date((apiMocks.openAgentShare.mock.calls[0]?.[1] as { expiresAt: string }).expiresAt);
    expect([expiresAt.getHours(), expiresAt.getMinutes(), expiresAt.getSeconds()]).toEqual([23, 59, 59]);

    await act(async () => button(q(node, "share-duration") ?? node, "2 小时")?.click());
    // 还没共享时换时长只是选择，不发请求。
    expect(apiMocks.openAgentShare).toHaveBeenCalledTimes(1);
  });

  it("没共享时选的时长记住：再打开面板仍选中它，提示里写明打开后按哪一档共享", async () => {
    apiMocks.openAgentShare.mockReset();
    let node = await render();
    expect(selectedDuration(node)).toBe("今天");
    await act(async () => button(q(node, "share-duration") ?? node, "直到我关闭")?.click());
    expect(q(node, "my-agent-share-state")?.textContent).toContain("打开后按「直到我关闭」共享");
    node = await rerender();
    expect(selectedDuration(node)).toBe("直到我关闭");
    await act(async () => q(node, "my-agent-switch")?.click());
    await settle(2);
    expect(apiMocks.openAgentShare).toHaveBeenCalledWith("room-1", { agentId: "agent-me", duration: "until_closed" });
  });

  it("已共享：面板按共享的到期时间选中对应档，不回到默认的「今天」", async () => {
    const at = (hours: number, minutes: number, seconds: number) => {
      const date = new Date();
      date.setHours(hours, minutes, seconds, 0);
      return date.toISOString();
    };
    const cases: [string | null, string][] = [
      [null, "直到我关闭"],
      [at(23, 59, 59), "今天"],
      [at(15, 42, 7), "2 小时"],
    ];
    for (const [expiresAt, label] of cases) {
      apiMocks.listRoomShares.mockResolvedValue({ items: [share({ id: "share-me", agent: myAgent, expiresAt })] });
      client.clear();
      const node = await rerender();
      expect(selectedDuration(node), String(expiresAt)).toBe(label);
    }
  });

  it("已共享：显示到期；改时长按新时长重开；关掉开关关闭共享", async () => {
    apiMocks.listRoomShares.mockResolvedValue({ items: [share(), share({ id: "share-me", agent: myAgent, expiresAt: null })] });
    const node = await render();
    expect(q(node, "my-agent-switch")?.getAttribute("aria-checked")).toBe("true");
    expect(q(node, "my-agent-share-state")?.textContent).toContain("已共享 · 直到关闭");
    // 选中的是实际共享的档：再点它不算改；点「今天」才按新时长重开。
    expect(selectedDuration(node)).toBe("直到我关闭");
    await act(async () => button(q(node, "share-duration") ?? node, "今天")?.click());
    await settle(2);
    expect(apiMocks.openAgentShare).toHaveBeenCalledWith("room-1", expect.objectContaining({ agentId: "agent-me", duration: "today", expiresAt: expect.any(String) }));
    await act(async () => q(node, "my-agent-switch")?.click());
    await settle(2);
    expect(apiMocks.closeAgentShare).toHaveBeenCalledWith("share-me");
  });

  it("本房间已共享的 Agent 显示在线与到期；别人的没共享的可以申请", async () => {
    const node = await render();
    const shared = [...node.querySelectorAll('[data-testid="shared-agent-row"]')];
    expect(shared.map((row) => row.getAttribute("data-agent-id"))).toEqual(["agent-wang"]);
    expect(shared[0]?.textContent).toContain("可用 · 直到关闭");
    const requestable = [...node.querySelectorAll<HTMLElement>('[data-testid="requestable-agent-row"]')];
    expect(requestable.map((row) => row.getAttribute("data-agent-id"))).toEqual(["agent-zhang"]);
    await act(async () => requestable[0]?.querySelector("button")?.click());
    await settle(2);
    expect(apiMocks.requestAgentShare).toHaveBeenCalledWith("room-1", "agent-zhang");
  });

  it("我已申请过的显示「已申请」不能再点", async () => {
    apiMocks.listShareRequests.mockResolvedValue({ items: [shareRequest({ agent: agent({ id: "agent-zhang", owner: ZHANG }), requester: ME })] });
    const node = await render();
    const row = node.querySelector<HTMLElement>('[data-testid="requestable-agent-row"]');
    expect(row?.querySelector("button")?.textContent).toBe("已申请");
    expect(row?.querySelector("button")?.disabled).toBe(true);
  });

  it("我收到的待处理申请：开启（按选的时长）或忽略", async () => {
    apiMocks.listShareRequests.mockResolvedValue({ items: [shareRequest({ id: "req-9", agent: myAgent, requester: WANG })] });
    const node = await render();
    const incoming = q(node, "incoming-share-request");
    expect(incoming?.textContent).toContain("小王 申请使用");
    await act(async () => button(incoming ?? node, "开启")?.click());
    await settle(2);
    expect(apiMocks.resolveShareRequest).toHaveBeenCalledWith("req-9", expect.objectContaining({ action: "accept", duration: "today", expiresAt: expect.any(String) }));
    await act(async () => button(incoming ?? node, "忽略")?.click());
    await settle(2);
    expect(apiMocks.resolveShareRequest).toHaveBeenLastCalledWith("req-9", { action: "ignore" });
  });

  it("项目没关联本机代码目录：引导先关联；本机正在为别的房间执行时说明", async () => {
    apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
    apiMocks.getSelfAgent.mockResolvedValue(ready({ activeRun: null, queuedRuns: 2 }));
    const node = await render();
    expect(q(node, "my-agent-no-mapping")?.textContent).toContain("关联代码目录");
    expect(node.textContent).toContain("还有 2 个在排队");
  });

  it("不同话题的讨论任务同时在跑：写出正在执行几个（2026-10-23 起不再一次只跑一个）", async () => {
    const run = (id: string, roomId: string) => ({ id, roomId }) as never;
    apiMocks.getSelfAgent.mockResolvedValue(ready({ activeRun: run("r1", "room-a"), activeRuns: [run("r1", "room-a"), run("r2", "room-b"), run("r3", "room-a")], queuedRuns: 1 }));
    const node = await render();
    expect(q(node, "my-agent-active-run")?.textContent).toBe("正在为讨论执行 3 个任务，还有 1 个在排队");
  });
});

describe("共享 Agent 面板：多 Agent（S6）", () => {
  const claude = agent({ id: "agent-me-claude", kind: "claude-code", owner: ME, deviceName: "MacBook Air", label: "李娜's Claude Code · MacBook Air" });

  it("本机登记的每家各一行开关，名字带产品名；只共享了 Claude Code 时只有它是开着的；共享开关旁有个人订阅的说明", async () => {
    apiMocks.getSelfAgent.mockResolvedValue(ready({ agents: [myAgent, claude] }));
    apiMocks.listRoomShares.mockResolvedValue({ items: [share({ id: "share-claude", agent: claude, expiresAt: null })] });
    const node = await render();
    const rows = [...node.querySelectorAll<HTMLElement>('[data-testid="my-agent-row"]')];
    expect(rows.map((row) => row.getAttribute("data-agent-kind"))).toEqual(["codex", "claude-code"]);
    expect(rows.map((row) => row.textContent)).toEqual(["李娜 的 Codex · MacBook Air", "李娜 的 Claude Code · MacBook Air"]);
    const switchOf = (kind: string) => node.querySelector<HTMLElement>(`[data-agent-kind="${kind}"] [data-testid="my-agent-switch"]`);
    expect(switchOf("codex")?.getAttribute("aria-checked")).toBe("false");
    expect(switchOf("claude-code")?.getAttribute("aria-checked")).toBe("true");
    expect(q(node, "my-agent-share-state")?.textContent).toContain("已共享 · 直到关闭");
    expect(q(node, "my-agent-subscription-note")?.textContent).toContain("个人订阅（如 Claude Pro / Max、ChatGPT Plus / Pro）");

    await act(async () => switchOf("claude-code")?.click());
    await settle(2);
    expect(apiMocks.closeAgentShare).toHaveBeenCalledWith("share-claude");
    await act(async () => switchOf("codex")?.click());
    await settle(2);
    expect(apiMocks.openAgentShare).toHaveBeenCalledWith("room-1", expect.objectContaining({ agentId: "agent-me" }));
  });

  it("云端支持多种 Agent：「共享本机的其他 Agent」列出做得到只读、还没登记的各家，不能用的灰显；选中后登记并按时长共享", async () => {
    cloudSupportsAgentKinds();
    apiMocks.addAgentKind.mockResolvedValue(claude);
    apiMocks.openAgentShare.mockResolvedValue(share({ id: "share-claude", agent: claude }));
    const node = await render();
    await settle(3);
    await openMenu(q(node, "share-another-agent"));
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    // Codex 已登记、Cursor 做不到只读：都不列；Gemini 需要登录：能选、写明状态（A3：不拒绝）；OpenCode 不能共享进讨论（ADR-0026 R4）：灰显并写明原因。
    expect(items.map((item) => item.textContent)).toEqual(["Claude Code", "Gemini CLI · 需要登录", "OpenCode · 不能共享进讨论"]);
    expect(items[1]?.getAttribute("aria-disabled")).toBeNull();
    expect(items[2]?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => items[0]?.click());
    await settle(3);
    expect(apiMocks.addAgentKind).toHaveBeenCalledWith("claude-code");
    expect(apiMocks.openAgentShare).toHaveBeenCalledWith("room-1", expect.objectContaining({ agentId: "agent-me-claude", duration: "today" }));
  });

  it("做不到「讨论里的任务读不到 SuDuo 数据目录」的种类（OpenCode，ADR-0026 R4）：选项里灰显写明不能共享；已登记的那行开关不能打开、写明原因", async () => {
    cloudSupportsAgentKinds();
    apiMocks.listLocalAgents.mockResolvedValue({
      defaultAgentId: "codex",
      agents: [localAgent("codex", "Codex", { roomShareable: true }), localAgent("opencode", "OpenCode", { readOnlyCapable: true, roomShareable: false })],
    });
    const opencode = agent({ id: "agent-me-oc", kind: "opencode", owner: ME, deviceName: "MacBook Air", label: "李娜's OpenCode · MacBook Air" });
    apiMocks.getSelfAgent.mockResolvedValue(ready({ agents: [myAgent, opencode] }));
    apiMocks.listRoomShares.mockResolvedValue({ items: [] });
    const node = await render();
    await settle(3);
    const row = node.querySelector<HTMLElement>('[data-agent-kind="opencode"]');
    expect(row?.querySelector('[data-testid="my-agent-switch"]')?.hasAttribute("disabled")).toBe(true);
    expect(row?.querySelector('[data-testid="my-agent-not-shareable"]')?.textContent).toContain("不能共享进讨论");
    expect(node.querySelector('[data-agent-kind="codex"] [data-testid="my-agent-not-shareable"]')).toBeNull();
  });

  it("其他家在哪个房间都没共享着时可以去掉（Codex 不能去掉）；还共享着就不给去掉", async () => {
    apiMocks.removeAgentKind.mockResolvedValue(null);
    apiMocks.getSelfAgent.mockResolvedValue(ready({ agents: [myAgent, { ...claude, activeShareCount: 0 }] }));
    apiMocks.listRoomShares.mockResolvedValue({ items: [] });
    let node = await render();
    const removes = [...node.querySelectorAll<HTMLElement>('[data-testid="my-agent-remove"]')];
    expect(removes).toHaveLength(1);
    expect(removes[0]?.closest('[data-testid="my-agent-row"]')?.getAttribute("data-agent-kind")).toBe("claude-code");
    expect(removes[0]?.getAttribute("aria-label")).toBe("不再在讨论里提供 李娜 的 Claude Code · MacBook Air（以后可以再添加）");
    await act(async () => removes[0]?.click());
    await settle(2);
    expect(apiMocks.removeAgentKind).toHaveBeenCalledWith("claude-code");

    apiMocks.getSelfAgent.mockResolvedValue(ready({ agents: [myAgent, { ...claude, activeShareCount: 1 }] }));
    client.clear();
    node = await rerender();
    expect(q(node, "my-agent-remove")).toBeNull();
  });

  it("云端不认多种 Agent（老云端）：不显示「共享本机的其他 Agent」，只能共享 Codex", async () => {
    const node = await render();
    await settle(3);
    expect(q(node, "share-another-agent")).toBeNull();
    expect(apiMocks.listLocalAgents).not.toHaveBeenCalled();
  });
});
