// @vitest-environment jsdom

import type { SessionCapabilitiesDto, SessionDto } from "@suduo/client-contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 会话头的「会话信息」：本会话挂的能力（能力层一期 C1-5a，需求 4.4）与运行提示。 */

const apiMocks = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children?: ReactNode } & Record<string, unknown>) => {
    const href = Object.entries(params ?? {}).reduce((path, [key, value]) => path.replace(`$${key}`, value), to);
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

const { SessionCapabilities, SessionInfoButton, SessionOpening } = await import("../src/features/sessions/SessionInfo.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

function capabilities(patch: Partial<SessionCapabilitiesDto> = {}): SessionCapabilitiesDto {
  return {
    skills: [{ capabilityId: "sk-1", name: "commit-style", skillName: "commit-style", description: "本组提交信息的写法", support: "native" }],
    skillsNote: null,
    mcp: [{ capabilityId: "mcp-1", name: "jira", shortName: "jira", toolCount: 8, readCount: 6, writeCount: 2 }],
    mcpNote: null,
    mcpPending: false,
    ...patch,
  };
}

function sessionFixture(patch: Partial<SessionDto> = {}): SessionDto {
  return {
    id: "s-1",
    projectId: "p1",
    title: "导出接口",
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    kind: "normal",
    agentId: "codex",
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    version: 1,
    threads: [],
    capabilities: capabilities(),
    ...patch,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
async function render(node: ReactNode): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(node));
  return container;
}
async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
const q = (node: ParentNode, id: string) => node.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (node: ParentNode, id: string) => [...node.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

beforeEach(() => {
  applyLocalePreference("zh-CN");
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
  applyLocalePreference("system");
  localStorage.clear();
});

describe("「能力」一节", () => {
  it("我的 MCP：名称、工具数（n 个只读 / m 个写）、写操作调用前确认；Skills：名称、说明、原生；不出现空状态", async () => {
    const node = await render(<SessionCapabilities capabilities={capabilities()} readonly={false} />);
    const mcp = all(node, "session-capability-mcp");
    expect(mcp.map((item) => item.dataset["name"])).toEqual(["jira"]);
    expect(mcp[0]?.dataset["toolCount"]).toBe("8");
    expect(mcp[0]?.textContent).toContain("8 个工具：6 个只读 / 2 个写");
    expect(q(node, "session-capabilities-write")?.textContent).toBe("写操作在调用之前会请你确认");
    const skill = q(node, "session-capability-skill");
    expect(skill?.dataset["support"]).toBe("native");
    expect(skill?.textContent).toContain("commit-style");
    expect(skill?.textContent).toContain("原生");
    expect(skill?.textContent).toContain("本组提交信息的写法");
    expect(q(node, "session-capabilities-degraded")).toBeNull();
    expect(q(node, "session-capabilities-empty")).toBeNull();
    expect(q(node, "session-capabilities")?.textContent).toContain("下次续接才生效");
  });

  it("工具数不知道时如实说；只读会话写「写操作不执行」", async () => {
    const node = await render(
      <SessionCapabilities
        capabilities={capabilities({ skills: [], mcp: [{ capabilityId: "mcp-1", name: "jira", shortName: "jira", toolCount: null, readCount: null, writeCount: null }] })}
        readonly
      />,
    );
    const mcp = q(node, "session-capability-mcp");
    expect(mcp?.dataset["toolCount"]).toBeUndefined();
    expect(mcp?.textContent).toContain("工具数还不知道");
    expect(q(node, "session-capabilities-write")?.textContent).toBe("只读会话：写操作不执行");
    expect(q(node, "session-capability-skill")).toBeNull();
    expect(q(node, "session-capabilities-pending")).toBeNull();
  });

  it("本次启动后还没接上过：写明列的是下次开回合时会挂上的", async () => {
    const node = await render(
      <SessionCapabilities
        capabilities={capabilities({ skills: [], mcpPending: true, mcp: [{ capabilityId: "mcp-1", name: "jira", shortName: "jira", toolCount: 2, readCount: 1, writeCount: 1 }] })}
        readonly={false}
      />,
    );
    expect(q(node, "session-capabilities-pending")?.textContent).toBe("SuDuo 这次启动后，这个会话还没接上：下面是下次开回合时会挂上的。");
  });

  it("降级：标「降级」并写明经 SuDuo 的 skill_list / skill_read 读取；Claude 只读档说明用不了 Skill", async () => {
    const node = await render(
      <SessionCapabilities
        capabilities={capabilities({
          mcp: [],
          skills: [{ capabilityId: "sk-1", name: "commit-style", skillName: "commit-style", description: "", support: "degraded" }],
          skillsNote: "readonly",
        })}
        readonly={false}
      />,
    );
    const skill = q(node, "session-capability-skill");
    expect(skill?.dataset["support"]).toBe("degraded");
    expect(skill?.textContent).toContain("降级");
    expect(q(node, "session-capabilities-degraded")?.textContent).toBe("这家 Agent 通过 SuDuo 的 skill_list / skill_read 读取 Skill");
    const note = q(node, "session-capabilities-note");
    expect(note?.dataset["note"]).toBe("readonly");
    expect(note?.textContent).toContain("Claude 只读档用不了 Skill");
    expect(q(node, "session-capability-mcp")).toBeNull();
  });

  it("房间会话：说明不提供我的能力，不给「去设置添加」", async () => {
    const node = await render(<SessionCapabilities capabilities={capabilities({ skills: [], skillsNote: "room", mcp: [], mcpNote: "room" })} readonly />);
    const note = q(node, "session-capabilities-note");
    expect(note?.dataset["note"]).toBe("room");
    expect(note?.textContent).toContain("房间会话");
    expect(q(node, "session-capabilities-empty")).toBeNull();
    expect(q(node, "session-capabilities-add")).toBeNull();
  });

  it("什么都没挂：空状态与「去设置 › 我的能力」入口", async () => {
    const node = await render(<SessionCapabilities capabilities={capabilities({ skills: [], mcp: [] })} readonly={false} />);
    expect(q(node, "session-capabilities-empty")?.textContent).toContain("这个会话没有挂我的能力");
    const add = q(node, "session-capabilities-add");
    expect(add?.getAttribute("href")).toBe("/settings/capabilities");
    expect(add?.textContent).toBe("去「设置 › 我的能力」添加");
    expect(q(node, "session-capability-mcp")).toBeNull();
    expect(q(node, "session-capability-skill")).toBeNull();
  });

  it("英文界面：各分支都没有中文（人写的说明除外）", async () => {
    applyLocalePreference("en");
    const cases: Array<[SessionCapabilitiesDto, boolean]> = [
      [capabilities({ skills: [{ capabilityId: "sk-1", name: "commit-style", skillName: "commit-style", description: "", support: "native" }] }), false],
      [capabilities({ mcp: [{ capabilityId: "m", name: "jira", shortName: "jira", toolCount: 1, readCount: 1, writeCount: 0 }], skills: [{ capabilityId: "sk-1", name: "x", skillName: "x", description: "", support: "degraded" }], skillsNote: "readonly" }), true],
      [capabilities({ mcp: [{ capabilityId: "m", name: "jira", shortName: "jira", toolCount: null, readCount: null, writeCount: null }], skills: [], mcpPending: true }), false],
      [capabilities({ skills: [], skillsNote: "room", mcp: [], mcpNote: "room" }), true],
      [capabilities({ skills: [], mcp: [] }), false],
    ];
    const texts: string[] = [];
    for (const [value, readonly] of cases) {
      const node = await render(<SessionCapabilities capabilities={value} readonly={readonly} />);
      texts.push(node.textContent ?? "");
      await act(async () => root?.unmount());
      container?.remove();
    }
    root = null;
    expect(texts.filter((text) => CJK.test(text))).toEqual([]);
    expect(texts[0]).toContain("8 tools: 6 read-only / 2 write");
    expect(texts[1]).toContain("1 tool: 1 read-only / 0 write");
    expect(texts[1]).toContain("skill_list / skill_read");
    expect(texts[2]).toContain("These will be mounted on its next turn");
    expect(texts[4]).toContain("Add them in Settings › My capabilities");
  });
});

describe("会话信息按钮", () => {
  it("没有能力数据、也没有运行提示时不显示（旧服务端）", async () => {
    const legacy: SessionDto = sessionFixture();
    delete legacy.capabilities;
    const node = await render(<SessionInfoButton session={legacy} notices={[]} />);
    expect(q(node, "session-info-button")).toBeNull();
  });

  it("打开时重取会话详情（工具数在 Agent 连上来之后才知道），运行提示也在面板里", async () => {
    apiMocks.getSession.mockResolvedValue(
      sessionFixture({ capabilities: capabilities({ mcp: [{ capabilityId: "mcp-1", name: "jira", shortName: "jira", toolCount: 3, readCount: 2, writeCount: 1 }] }) }),
    );
    const initial = sessionFixture({ capabilities: capabilities({ mcp: [{ capabilityId: "mcp-1", name: "jira", shortName: "jira", toolCount: null, readCount: null, writeCount: null }] }) });
    const node = await render(<SessionInfoButton session={initial} notices={[{ id: "n1", ts: 1, text: "模型不支持图片", level: "info" }]} />);
    const button = q(node, "session-info-button");
    expect(button?.getAttribute("aria-label")).toBe("会话信息（运行提示 1 条）");
    expect(q(document.body, "session-info-panel")).toBeNull();
    await act(async () => button?.click());
    // 等重取回来（轮询，不靠固定的几次让出）。
    await vi.waitFor(() => expect(q(document.body, "session-capability-mcp")?.dataset["toolCount"]).toBe("3"));
    expect(apiMocks.getSession).toHaveBeenCalledWith("s-1");
    const panel = q(document.body, "session-info-panel");
    expect(panel?.textContent).toContain("会话信息");
    // 面板有可访问名：指向标题。
    const labelledBy = panel?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(labelledBy)?.textContent).toBe("会话信息");
    expect(q(panel!, "session-info-notices")?.textContent).toContain("模型不支持图片");
  });

  it("重取失败时用打开前的那份；没有运行提示时按钮名就是「会话信息」", async () => {
    apiMocks.getSession.mockRejectedValue(new Error("offline"));
    const node = await render(<SessionInfoButton session={sessionFixture()} notices={[]} />);
    const button = q(node, "session-info-button");
    expect(button?.getAttribute("aria-label")).toBe("会话信息");
    await act(async () => button?.click());
    await vi.waitFor(() => expect(apiMocks.getSession).toHaveBeenCalled());
    await settle();
    const panel = q(document.body, "session-info-panel");
    expect(q(panel!, "session-capability-mcp")?.dataset["toolCount"]).toBe("8");
    expect(q(panel!, "session-info-notices")).toBeNull();
  });
});

describe("「开场带的项目知识」一节（KV1、KV2）", () => {
  const opening = {
    knowledge: {
      docsPath: "docs",
      entry: "docs/00_项目总览.md",
      evergreen: ["docs/01_架构设计/总架构.md", "docs/06_经验沉淀/避坑.md"],
      requirement: ["docs/02_需求设计/REQ-1-导出.md"],
      evergreenMore: 3,
      requirementMore: 0,
      total: 40,
    },
    memory: { names: ["本机开发环境", "发版流程"], total: 5 },
    recordedAt: Date.now() - 5 * 60_000,
  };

  it("列了几篇文档、几条记忆，点开看是哪几篇、哪几条；没列出的写明还有多少", async () => {
    const node = await render(<SessionOpening opening={opening} />);
    const section = q(node, "session-opening")!;
    expect(section.dataset["known"]).toBe("true");
    expect(q(section, "session-opening-knowledge")?.dataset["state"]).toBe("listed");
    expect(q(section, "session-opening-knowledge")?.querySelector("summary")?.textContent).toBe("知识库：目录里列了 4 篇（当时一共 40 篇，其余靠搜索找）");
    expect(q(section, "session-opening-memory")?.querySelector("summary")?.textContent).toBe("记忆：索引里列了 2 条（当时一共 5 条）");
    expect(all(section, "session-opening-item").map((item) => item.textContent)).toEqual([
      "docs/00_项目总览.md",
      "docs/01_架构设计/总架构.md",
      "docs/06_经验沉淀/避坑.md",
      "docs/02_需求设计/REQ-1-导出.md",
      "本机开发环境",
      "发版流程",
    ]);
    expect(section.textContent).toContain("另有 3 项没列出");
    expect(section.textContent).toContain("记于 5 分钟前");
  });

  it("没带的写明没带；没有列目录、当时还没有记忆各有各的说法", async () => {
    const node = await render(<SessionOpening opening={{ knowledge: null, memory: null, recordedAt: Date.now() }} />);
    expect(q(node, "session-opening-knowledge")?.dataset["state"]).toBe("none");
    expect(q(node, "session-opening-knowledge")?.textContent).toContain("知识库：没带");
    expect(q(node, "session-opening-memory")?.dataset["state"]).toBe("none");
    expect(q(node, "session-opening-memory")?.textContent).toContain("记忆：没带");
    await act(async () => root?.unmount());
    container?.remove();

    const bare = await render(
      <SessionOpening opening={{ knowledge: { docsPath: "docs", entry: null, evergreen: [], requirement: [], evergreenMore: 0, requirementMore: 0, total: 2 }, memory: { names: [], total: 0 }, recordedAt: Date.now() }} />,
    );
    expect(q(bare, "session-opening-knowledge")?.dataset["state"]).toBe("bare");
    expect(q(bare, "session-opening-knowledge")?.textContent).toBe("知识库：没有列目录（当时一共 2 篇，靠搜索找）");
    expect(q(bare, "session-opening-memory")?.dataset["state"]).toBe("empty");
  });

  it("这个会话按哪一档工作方式开的（K3）：文档驱动、轻量、当时没读到各有各的说法；较早的记录里没有这一项就不显示", async () => {
    const base = { knowledge: null, memory: null, recordedAt: Date.now() };
    for (const [playbook, value, expected] of [
      ["docs", "docs", "工作方式：文档驱动"],
      ["light", "light", "工作方式：轻量"],
      [null, "unknown", "当时没读到项目的设置"],
    ] as const) {
      const node = await render(<SessionOpening opening={{ ...base, playbook }} />);
      expect(q(node, "session-opening-playbook")?.dataset["value"]).toBe(value);
      expect(q(node, "session-opening-playbook")?.textContent).toContain(expected);
      await act(async () => root?.unmount());
      container?.remove();
    }
    // 委派的子会话、评审、并行试做：不带工作规则——照实写，不显示成「轻量」（第四轮复核 中 1）。
    const subordinate = await render(<SessionOpening opening={{ ...base, playbook: "light" }} subordinate />);
    expect(q(subordinate, "session-opening-playbook")?.dataset["value"]).toBe("subordinate");
    expect(q(subordinate, "session-opening-playbook")?.textContent).toContain("委派、评审、并行试做的会话不带项目的工作规则");
    await act(async () => root?.unmount());
    container?.remove();
    // 沿用上一次记下的档位（线程重建时没读到项目的设置）：照实写，不显示成这一次读到的（第五轮复核）。
    const carried = await render(<SessionOpening opening={{ ...base, playbook: "docs", playbookCarried: true }} />);
    expect(q(carried, "session-opening-playbook")?.dataset["carried"]).toBe("true");
    expect(q(carried, "session-opening-playbook")?.textContent).toContain("沿用的是这个会话上一次的");
    await act(async () => root?.unmount());
    container?.remove();
    const older = await render(<SessionOpening opening={base} />);
    expect(q(older, "session-opening-playbook")).toBeNull();
  });

  it("没有记录：写明不知道，不显示成没带", async () => {
    const node = await render(<SessionOpening opening={undefined} />);
    expect(q(node, "session-opening")?.dataset["known"]).toBe("false");
    expect(q(node, "session-opening")?.textContent).toContain("没有记录：不知道这个会话开场时带了哪些项目知识");
    expect(q(node, "session-opening-knowledge")).toBeNull();
  });

  it("英文界面没有中文（路径与记忆名字是人写的，除外）", async () => {
    applyLocalePreference("en");
    const node = await render(<SessionOpening opening={{ ...opening, knowledge: { ...opening.knowledge, entry: "docs/overview.md", evergreen: ["docs/arch.md"], requirement: [] }, memory: { names: ["dev setup"], total: 1 } }} />);
    expect(q(node, "session-opening")?.textContent).not.toMatch(CJK);
    expect(q(node, "session-opening-knowledge")?.querySelector("summary")?.textContent).toBe("Knowledge base: 2 documents listed (40 in total at the time; the rest are found by search)");
  });
});
