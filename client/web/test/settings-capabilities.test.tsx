// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CapabilityDto, CapabilityListDto, McpCapabilityTestDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  createMcpCapability: vi.fn(),
  getSettings: vi.fn(),
  globalSkills: vi.fn(),
  inspectLocalDir: vi.fn(),
  installSkillCapability: vi.fn(),
  listCapabilities: vi.fn(),
  listLocalDirs: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  listRequirementsProjects: vi.fn(),
  modelProvider: vi.fn(),
  removeMcpCapability: vi.fn(),
  removeSkillCapability: vi.fn(),
  requirementsSettings: vi.fn(),
  setCapabilityProjects: vi.fn(),
  skillCatalog: vi.fn(),
  testMcpCapability: vi.fn(),
  updateMcpCapability: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import {
  buttonByText,
  click,
  localSettings,
  menuItem,
  MockEventSource,
  modelProviderSettings,
  openMenu,
  renderSettings,
  requirementsSettings,
  setInputValue,
  settle,
  type SettingsHarness,
} from "./settings-harness.js";

/** 设置 › 能力 › 我的能力（能力层一期 C1-4）。 */

const SECRET = "sk-live-0123456789abcd";

const AGENTS: CapabilityListDto["agents"] = [
  { id: "codex", displayName: "Codex", channel: "codex-app-server" },
  { id: "claude-code", displayName: "Claude Code", channel: "claude-sdk" },
  { id: "opencode", displayName: "OpenCode", channel: "acp" },
];

function mcpCapability(overrides: Partial<CapabilityDto> = {}, mcp: Partial<NonNullable<CapabilityDto["mcp"]>> = {}): CapabilityDto {
  return {
    id: "cap-mcp",
    kind: "mcp",
    name: "db-readonly",
    shortName: "db_readonly",
    source: { type: "manual", location: null, ref: null, subdir: null },
    projects: { allProjects: true, overrides: [] },
    support: AGENTS.map((agent) => ({ agentId: agent.id, level: "native" as const })),
    mcp: {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/pg-mcp", "--dsn", "${DB_PASSWORD}"],
      env: [
        { name: "TOKEN", secret: true, value: null, filled: true, masked: "••••abcd" },
        { name: "MODE", secret: false, value: "readonly", filled: true, masked: null },
      ],
      url: null,
      headers: [],
      secretVars: [{ name: "DB_PASSWORD", secret: true, value: null, filled: false, masked: null }],
      tools: { total: 2, read: 1, write: 1, testedAt: 1 },
      ...mcp,
    },
    skill: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function skillCapability(overrides: Partial<CapabilityDto> = {}): CapabilityDto {
  return {
    id: "cap-skill",
    kind: "skill",
    name: "commit-style",
    shortName: "commit_style",
    source: { type: "git", location: "https://example.com/team/skills.git", ref: "main", subdir: "skills/commit-style" },
    projects: { allProjects: true, overrides: [] },
    support: AGENTS.map((agent) => ({ agentId: agent.id, level: agent.channel === "acp" ? ("degraded" as const) : ("native" as const) })),
    mcp: null,
    skill: { skillName: "commit-style", description: "本组提交信息的写法", preview: "# Commit style\nUse imperative mood.", installDir: "/data/capabilities/skills/commit-style" },
    createdAt: 2,
    updatedAt: 2,
    ...overrides,
  };
}

function listOf(...items: CapabilityDto[]): CapabilityListDto {
  return { items, agents: AGENTS };
}

function mapping(localProjectId: string, remoteProjectId: string, name: string) {
  return {
    remoteProjectId,
    localProjectId,
    rootPath: `/code/${localProjectId}`,
    localProjectName: name,
    lastValidatedAt: 0,
    verification: { exists: true, readable: true, writable: true, executable: true, available: true, message: "" },
  };
}

let harness: SettingsHarness | null = null;

async function open(path: string): Promise<SettingsHarness> {
  harness = await renderSettings(path);
  return harness;
}

const rows = (node: ParentNode) => [...node.querySelectorAll<HTMLElement>('[data-testid="capability-row"]')];

/** 等到 get() 拿到东西（CI 机器慢时视图切换、菜单弹出要多几轮）。 */
async function eventually<T>(get: () => T | null | undefined, rounds = 50): Promise<T> {
  for (let index = 0; index < rounds; index += 1) {
    const value = get();
    if (value !== null && value !== undefined) return value;
    await settle(1);
  }
  throw new Error("等不到期望的元素");
}

/** 打开某一类能力第一行的「更多」菜单并点一项。 */
async function chooseRowAction(node: ParentNode, kind: "mcp" | "skill", action: string): Promise<void> {
  const row = await eventually(() => rows(node).find((item) => item.dataset["kind"] === kind));
  await openMenu(row.querySelector('[data-testid="capability-more"]'));
  await click(await eventually(() => menuItem(action)));
}
const dialog = () => document.querySelector<HTMLElement>('[data-testid="form-dialog"]');

/** 分段控件里的一项（按文字找）。 */
function segment(control: string, label: string, scope: ParentNode = document): HTMLElement | undefined {
  return [...scope.querySelectorAll<HTMLElement>(`[data-testid="${control}"] button`)].find((button) => button.textContent?.trim().startsWith(label));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setTextareaValue(element: HTMLTextAreaElement | null, value: string): void {
  if (element === null) throw new Error("textarea not found");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openEdit(node: ParentNode): Promise<HTMLElement> {
  await openMenu(rows(node)[0]!.querySelector('[data-testid="capability-more"]'));
  await click(menuItem("修改"));
  return document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
}

async function type(selector: string, value: string, scope: ParentNode = document) {
  const input = scope.querySelector<HTMLInputElement>(selector);
  await act(async () => setInputValue(input, value));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  apiMocks.codexModels.mockResolvedValue({ models: [], items: [] });
  apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
  apiMocks.getSettings.mockResolvedValue(localSettings());
  apiMocks.globalSkills.mockResolvedValue({ items: [], root: "/tmp/skills" });
  apiMocks.inspectLocalDir.mockResolvedValue({ path: "/x", exists: true, isDirectory: true, readable: true, writable: false, isGitRepo: false, branch: null, linkedRemoteProjectIds: [] });
  apiMocks.listCapabilities.mockResolvedValue(listOf(mcpCapability(), skillCapability()));
  apiMocks.listLocalDirs.mockResolvedValue({ path: "/home/me", home: "/home/me", parent: "/home", entries: [], recent: [], truncated: false });
  apiMocks.listMcpServers.mockResolvedValue({ items: [], statusAvailable: true });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsProjects.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
  apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings());
  apiMocks.skillCatalog.mockResolvedValue({ items: [] });
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(async () => {
  await harness?.unmount();
  harness = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("我的能力：列表", () => {
  it("MCP 一项显示名称、类型、来源、启用的项目、各家 Agent 的支持、工具统计与凭据掩码", async () => {
    const { node } = await open("/settings/capabilities");
    expect(node.querySelector('[data-testid="settings-group-capabilities"] h2')?.textContent).toBe("我的能力");
    const [row] = rows(node);
    expect(row?.dataset["name"]).toBe("db-readonly");
    expect(row?.textContent).toContain("MCP · 命令行");
    expect(row?.querySelector('[data-testid="capability-source"]')?.textContent).toContain("手动添加");
    // 参数里的 ${名} 原样显示（不是密钥值）。
    expect(row?.querySelector('[data-testid="capability-source"]')?.textContent).toContain("npx -y @acme/pg-mcp --dsn ${DB_PASSWORD}");
    expect(row?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("全部项目");
    const support = [...(row?.querySelectorAll<HTMLElement>('[data-testid="capability-support"]') ?? [])];
    expect(support.map((item) => [item.dataset["agentId"], item.dataset["level"]])).toEqual([
      ["codex", "native"],
      ["claude-code", "native"],
      ["opencode", "native"],
    ]);
    expect(row?.querySelector('[data-testid="capability-tools"]')?.textContent).toBe("工具 2 个（1 个只读、1 个会写）");
    const credentials = row?.querySelector('[data-testid="capability-credentials"]')?.textContent ?? "";
    expect(credentials).toContain("TOKEN ••••abcd");
    expect(credentials).toContain("DB_PASSWORD 未填");
    // 非密钥的环境变量不算凭据。
    expect(credentials).not.toContain("MODE");
    // MCP 各家都是原生，「原生 / 降级」的说明只放在 Skills 下。
    expect(node.querySelector('[data-testid="capability-support-legend"]')).toBeNull();
  });

  it("切到 Skills 视图：Skill 显示说明、git 来源，ACP 各家标降级；可展开正文预览；视图记在本机", async () => {
    const { node } = await open("/settings/capabilities");
    await click(segment("capability-view", "Skills", node));
    const [row] = rows(node);
    expect(row?.dataset["kind"]).toBe("skill");
    expect(row?.textContent).toContain("本组提交信息的写法");
    expect(row?.querySelector('[data-testid="capability-source"]')?.textContent).toContain("https://example.com/team/skills.git");
    expect(row?.querySelector('[data-testid="capability-source"]')?.textContent).toContain("分支或标签 main");
    const degraded = row?.querySelector<HTMLElement>('[data-testid="capability-support"][data-agent-id="opencode"]');
    expect(degraded?.dataset["level"]).toBe("degraded");
    expect(degraded?.textContent).toContain("降级");
    expect(node.querySelector('[data-testid="capability-support-legend"]')?.textContent).toContain("◐ 降级");
    expect(node.querySelector('[data-testid="capability-add"]')?.textContent).toContain("添加 Skill");
    await click(row?.querySelector('[data-testid="capability-preview-toggle"]'));
    expect(node.querySelector('[data-testid="capability-skill-preview"]')?.textContent).toContain("Use imperative mood.");
    expect(localStorage.getItem("suduo.settings.capabilities.view")).toBe('"skill"');
  });

  it("Skill 目录里有嵌套的 SKILL.md 时如实提示它们不生效；没有就不提", async () => {
    const base = skillCapability().skill!;
    apiMocks.listCapabilities.mockResolvedValue(
      listOf(
        skillCapability({ skill: { ...base, nestedSkillFiles: ["tools/lint/SKILL.md", "a/SKILL.md", "b/SKILL.md", "c/SKILL.md"] } }),
        skillCapability({ id: "cap-plain", name: "plain" }),
      ),
    );
    const { node } = await open("/settings/capabilities");
    await click(segment("capability-view", "Skills", node));
    const [nested, plain] = rows(node);
    const hint = nested?.querySelector<HTMLElement>('[data-testid="capability-nested-skills"]');
    expect(hint?.textContent).toContain("目录里还有 4 个嵌套的 SKILL.md（tools/lint/SKILL.md、a/SKILL.md、b/SKILL.md 等）");
    expect(hint?.textContent).toContain("嵌套的不会作为 Skill 生效");
    expect(hint?.title).toBe("tools/lint/SKILL.md\na/SKILL.md\nb/SKILL.md\nc/SKILL.md");
    expect(plain?.querySelector('[data-testid="capability-nested-skills"]')).toBeNull();
  });

  it("搜索结果带 #capability-skills 进来时直接是 Skills 视图", async () => {
    const { node } = await open("/settings/capabilities#capability-skills");
    expect(rows(node).map((row) => row.dataset["kind"])).toEqual(["skill"]);
  });

  it("没有能力时：空状态说明「装一次，所有 Agent 自动挂上」并给添加入口", async () => {
    apiMocks.listCapabilities.mockResolvedValue(listOf());
    const { node } = await open("/settings/capabilities");
    const empty = node.querySelector('[data-testid="empty-state"]');
    expect(empty?.textContent).toContain("还没有添加 MCP");
    expect(empty?.textContent).toContain("装一次，所有 Agent 自动挂上");
    await click(buttonByText(empty ?? node, "添加 MCP"));
    expect(document.querySelector('[data-testid="capability-mcp-form"]')).not.toBeNull();
  });
});

describe("我的能力：添加 / 修改 MCP", () => {
  it("必填项没填不发请求；标为密钥的环境变量用密码框，值随添加一起发出", async () => {
    apiMocks.createMcpCapability.mockResolvedValue(mcpCapability({ id: "cap-new", name: "fake" }));
    const { node } = await open("/settings/capabilities");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.createMcpCapability).not.toHaveBeenCalled();
    expect(form.textContent).toContain("请填写名称");
    expect(form.textContent).toContain("请填写命令");

    await type('[data-testid="capability-mcp-name"]', "fake", form);
    await type('[data-testid="capability-mcp-command"]', "node", form);
    await type('[data-testid="capability-mcp-args"]', '/opt/fake.mjs "--label=a b" --token ${API_TOKEN}', form);
    expect(form.querySelector('[data-testid="capability-undefined-vars"]')?.textContent).toContain("API_TOKEN");
    await click(form.querySelector('[data-testid="capability-field-add"][data-kind="env"]'));
    const envRow = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')!;
    await type('[data-testid="capability-field-name"]', "FAKE_MCP_TOKEN", envRow);
    await click(envRow.querySelector('[data-testid="capability-field-secret"]'));
    expect(envRow.querySelector<HTMLInputElement>('[data-testid="capability-field-value"]')?.type).toBe("password");
    await type('[data-testid="capability-field-value"]', SECRET, envRow);
    await click(form.querySelector('[data-testid="capability-field-add"][data-kind="var"]'));
    const varRow = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="var"]')!;
    expect(varRow.querySelector<HTMLInputElement>('[data-testid="capability-field-value"]')?.type).toBe("password");
    await type('[data-testid="capability-field-name"]', "API_TOKEN", varRow);
    await type('[data-testid="capability-field-value"]', "tok-1", varRow);
    expect(form.querySelector('[data-testid="capability-undefined-vars"]')).toBeNull();
    expect(form.textContent).toContain("OAuth");

    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.createMcpCapability).toHaveBeenCalledWith({
      name: "fake",
      config: {
        transport: "stdio",
        command: "node",
        args: ["/opt/fake.mjs", "--label=a b", "--token", "${API_TOKEN}"],
        env: [{ name: "FAKE_MCP_TOKEN", secret: true, value: SECRET }],
        secretVars: [{ name: "API_TOKEN", value: "tok-1" }],
      },
    });
    await settle();
    expect(document.querySelector('[data-testid="capability-mcp-form"]')).toBeNull();
  });

  it("变量名不合法、重名时指出那一行，不发请求", async () => {
    const { node } = await open("/settings/capabilities");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    await type('[data-testid="capability-mcp-name"]', "x", form);
    await type('[data-testid="capability-mcp-command"]', "node", form);
    await click(form.querySelector('[data-testid="capability-field-add"][data-kind="env"]'));
    await type('[data-testid="capability-field-name"]', "1BAD", form);
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.createMcpCapability).not.toHaveBeenCalled();
    expect(form.querySelector('[data-testid="capability-field-name"]')?.getAttribute("aria-invalid")).toBe("true");
    expect(form.textContent).toContain("变量名要以字母或下划线开头");
  });

  it("HTTP 方式：地址要是 http(s)；请求头可标密钥", async () => {
    apiMocks.createMcpCapability.mockResolvedValue(mcpCapability({ id: "cap-http" }));
    const { node } = await open("/settings/capabilities");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    await click(segment("capability-mcp-transport", "HTTP", form));
    await type('[data-testid="capability-mcp-name"]', "remote", form);
    await type('[data-testid="capability-mcp-url"]', "ftp://example.com", form);
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.createMcpCapability).not.toHaveBeenCalled();
    expect(form.textContent).toContain("http:// 或 https://");
    await type('[data-testid="capability-mcp-url"]', "https://mcp.example.com/${TENANT}/mcp", form);
    await click(form.querySelector('[data-testid="capability-field-add"][data-kind="header"]'));
    const header = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="header"]')!;
    await type('[data-testid="capability-field-name"]', "Authorization", header);
    await click(header.querySelector('[data-testid="capability-field-secret"]'));
    await type('[data-testid="capability-field-value"]', "Bearer abc", header);
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.createMcpCapability).toHaveBeenCalledWith({
      name: "remote",
      config: {
        transport: "http",
        url: "https://mcp.example.com/${TENANT}/mcp",
        headers: [{ name: "Authorization", secret: true, value: "Bearer abc" }],
        secretVars: [],
      },
    });
  });

  it("修改：已保存的密钥只显示掩码、留空 = 保留（不发值）；只改名称时不带连接方式", async () => {
    apiMocks.updateMcpCapability.mockImplementation(async (_id: string, body: { name?: string }) => mcpCapability({ name: body.name ?? "db-readonly" }));
    const { node } = await open("/settings/capabilities");
    const [row] = rows(node);
    await openMenu(row!.querySelector('[data-testid="capability-more"]'));
    await click(menuItem("修改"));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    const token = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')!;
    const tokenValue = token.querySelector<HTMLInputElement>('[data-testid="capability-field-value"]')!;
    expect(tokenValue.type).toBe("password");
    expect(tokenValue.value).toBe("");
    expect(tokenValue.placeholder).toContain("••••abcd");
    // 界面上没有密钥明文（读回本来也只有掩码）。
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(form.textContent).toContain("db_readonly__");

    await type('[data-testid="capability-mcp-name"]', "db-ro", form);
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.updateMcpCapability).toHaveBeenLastCalledWith("cap-mcp", { name: "db-ro" });

    await settle();
    await openMenu(rows(node)[0]!.querySelector('[data-testid="capability-more"]'));
    await click(menuItem("修改"));
    const again = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    await type('[data-testid="capability-mcp-command"]', "uvx", again);
    await click(again.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.updateMcpCapability).toHaveBeenLastCalledWith("cap-mcp", {
      config: {
        transport: "stdio",
        command: "uvx",
        args: ["-y", "@acme/pg-mcp", "--dsn", "${DB_PASSWORD}"],
        env: [
          { name: "TOKEN", secret: true },
          { name: "MODE", value: "readonly" },
        ],
        secretVars: [{ name: "DB_PASSWORD", value: "" }],
      },
    });
  });

  it("修改时换了连接方式：告知原来那种方式的字段（含已存密钥）保存后不再保留", async () => {
    const { node } = await open("/settings/capabilities");
    await openMenu(rows(node)[0]!.querySelector('[data-testid="capability-more"]'));
    await click(menuItem("修改"));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    expect(form.querySelector('[data-testid="capability-transport-change"]')).toBeNull();
    await click(segment("capability-mcp-transport", "HTTP", form));
    expect(form.querySelector('[data-testid="capability-transport-change"]')?.textContent).toContain("环境变量（含已保存的密钥）不再保留");
  });

  it("已存的密钥这次保存会被清掉时在原处说明（取消密钥、改名、清空名字、删掉整行），只告知不拦", async () => {
    apiMocks.updateMcpCapability.mockResolvedValue(mcpCapability());
    const { node } = await open("/settings/capabilities");
    const form = await openEdit(node);
    const token = () => form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')!;
    expect(form.querySelector('[data-testid="capability-field-clears"]')).toBeNull();
    // 换成新值不算清掉。
    await type('[data-testid="capability-field-value"]', "new-value", token());
    expect(form.querySelector('[data-testid="capability-field-clears"]')).toBeNull();
    await type('[data-testid="capability-field-value"]', "", token());
    // 取消「密钥」。
    await click(token().querySelector('[data-testid="capability-field-secret"]'));
    expect(token().querySelector('[data-testid="capability-field-clears"]')?.textContent).toBe("保存后会清掉 TOKEN 已存的值（••••abcd）");
    await click(token().querySelector('[data-testid="capability-field-secret"]'));
    expect(form.querySelector('[data-testid="capability-field-clears"]')).toBeNull();
    // 改名、清空名字。
    await type('[data-testid="capability-field-name"]', "TOKEN2", token());
    expect(token().querySelector('[data-testid="capability-field-clears"]')).not.toBeNull();
    await type('[data-testid="capability-field-name"]', "", token());
    expect(token().querySelector('[data-testid="capability-field-clears"]')).not.toBeNull();
    // 删掉整行。
    await click(token().querySelector('[data-testid="capability-field-remove"]'));
    expect(form.querySelector('[data-testid="capability-field-removed"]')?.textContent).toBe("删掉的 TOKEN：保存后会清掉已存的值");
    // 不拦：照样能保存。
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.updateMcpCapability).toHaveBeenCalledWith("cap-mcp", {
      config: expect.objectContaining({ env: [{ name: "MODE", value: "readonly" }] }),
    });
  });

  it("密钥的复选框读屏念出是哪一项；密钥框不用会被填登录密码的写法", async () => {
    const { node } = await open("/settings/capabilities");
    const form = await openEdit(node);
    const token = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')!;
    expect(token.querySelector('[data-testid="capability-field-secret"]')?.getAttribute("aria-label")).toBe("环境变量第 1 项（TOKEN）标为密钥");
    // jsdom 没有 -webkit-text-security：退回 new-password 密码框，并请密码管理器忽略。
    const value = token.querySelector<HTMLInputElement>('[data-testid="capability-field-value"]')!;
    expect(value.type).toBe("password");
    expect(value.getAttribute("autocomplete")).toBe("new-password");
    expect(value.hasAttribute("data-1p-ignore")).toBe(true);
    expect(value.getAttribute("data-lpignore")).toBe("true");
    const secretVar = form.querySelector<HTMLInputElement>('[data-testid="capability-field-row"][data-kind="var"] [data-testid="capability-field-value"]')!;
    expect(secretVar.getAttribute("autocomplete")).toBe("new-password");
  });

  it("支持遮挡时：密钥是普通文本框 / 多行框加圆点遮挡（不是密码框）；环境变量的值可以多行，换行原样发出", async () => {
    vi.stubGlobal("CSS", { supports: (property: string) => property === "-webkit-text-security" });
    apiMocks.createMcpCapability.mockResolvedValue(mcpCapability({ id: "cap-pem" }));
    const { node } = await open("/settings/capabilities");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-mcp-form"]')!;
    await type('[data-testid="capability-mcp-name"]', "pem", form);
    await type('[data-testid="capability-mcp-command"]', "node", form);
    await click(form.querySelector('[data-testid="capability-field-add"][data-kind="env"]'));
    const envRow = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')!;
    await type('[data-testid="capability-field-name"]', "PRIVATE_KEY", envRow);
    await click(envRow.querySelector('[data-testid="capability-field-secret"]'));
    const value = envRow.querySelector<HTMLTextAreaElement>('[data-testid="capability-field-value"]')!;
    expect(value.tagName).toBe("TEXTAREA");
    expect(value.dataset["secretMask"]).toBe("css");
    expect(value.className).toContain("[-webkit-text-security:disc]");
    const pem = "-----BEGIN KEY-----\nabc\n-----END KEY-----";
    await act(async () => setTextareaValue(value, pem));
    await click(form.querySelector('[data-testid="capability-field-add"][data-kind="var"]'));
    const varValue = form.querySelector<HTMLInputElement>('[data-testid="capability-field-row"][data-kind="var"] [data-testid="capability-field-value"]')!;
    expect(varValue.type).toBe("text");
    expect(varValue.dataset["secretMask"]).toBe("css");
    await click(form.querySelector('[data-testid="capability-field-row"][data-kind="var"] [data-testid="capability-field-remove"]'));
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.createMcpCapability).toHaveBeenCalledWith({
      name: "pem",
      config: { transport: "stdio", command: "node", args: [], env: [{ name: "PRIVATE_KEY", secret: true, value: pem }], secretVars: [] },
    });
  });

  it("遮挡不了多行时（退回单行密钥框）：粘贴的内容有换行就说一句", async () => {
    const { node } = await open("/settings/capabilities");
    const form = await openEdit(node);
    const token = form.querySelector<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')!;
    const value = token.querySelector<HTMLInputElement>('[data-testid="capability-field-value"]')!;
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { getData: () => "line1\nline2" } });
      value.dispatchEvent(event);
    });
    expect(token.querySelector('[data-testid="capability-field-newline"]')?.textContent).toContain("换行被去掉了");
    // 非密钥的环境变量本来就是多行框。
    const mode = form.querySelectorAll<HTMLElement>('[data-testid="capability-field-row"][data-kind="env"]')[1]!;
    expect(mode.querySelector('[data-testid="capability-field-value"]')?.tagName).toBe("TEXTAREA");
  });

  it("修改时什么都没改：直接关掉，不发请求", async () => {
    const { node } = await open("/settings/capabilities");
    await openMenu(rows(node)[0]!.querySelector('[data-testid="capability-more"]'));
    await click(menuItem("修改"));
    await click(document.querySelector('[data-testid="capability-mcp-submit"]'));
    expect(apiMocks.updateMcpCapability).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });
});

describe("我的能力：测试", () => {
  const toolsResult = (ok: boolean): McpCapabilityTestDto => ({
    ok,
    durationMs: 1234,
    server: ok ? { name: "fake-upstream", version: "1.0.0" } : null,
    tools: ok
      ? [
          { name: "lookup", exposedName: "db_readonly__lookup", title: "Lookup", description: "Look up a record.", risk: "read", params: [{ name: "id", type: "string", required: true }] },
          { name: "create_item", exposedName: "db_readonly__create_item", title: null, description: "Create an item.", risk: "write", params: [] },
        ]
      : [],
    error: ok ? null : { code: "exited", message: "MCP 进程已退出（退出码 2）：fatal: cannot connect with ••••abcd" },
    capability: mcpCapability({}, { tools: ok ? { total: 2, read: 1, write: 1, testedAt: 9 } : null }),
  });

  it("连上了：列出工具清单与只读 / 写判定", async () => {
    apiMocks.testMcpCapability.mockResolvedValue(toolsResult(true));
    const { node } = await open("/settings/capabilities");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-test"]'));
    expect(apiMocks.testMcpCapability).toHaveBeenCalledWith("cap-mcp");
    const panel = node.querySelector<HTMLElement>('[data-testid="capability-test-result"]')!;
    expect(panel.dataset["status"]).toBe("ok");
    expect(panel.textContent).toContain("连上了");
    expect(panel.textContent).toContain("fake-upstream 1.0.0");
    expect(panel.textContent).toContain("共 2 个工具：1 个只读、1 个会写");
    const tools = [...panel.querySelectorAll<HTMLElement>('[data-testid="capability-tool"]')];
    expect(tools.map((tool) => [tool.dataset["tool"], tool.dataset["risk"]])).toEqual([
      ["lookup", "read"],
      ["create_item", "write"],
    ]);
    expect(tools[0]?.textContent).toContain("只读");
    expect(tools[0]?.textContent).toContain("id（必填）");
    expect(tools[1]?.textContent).toContain("写");
    await click(buttonByText(panel, "收起"));
    expect(node.querySelector('[data-testid="capability-test-result"]')).toBeNull();
  });

  it("连不上：如实说明原因（接口 200 + ok = false），不当成接口失败", async () => {
    apiMocks.testMcpCapability.mockResolvedValue(toolsResult(false));
    const { node } = await open("/settings/capabilities");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-test"]'));
    const panel = node.querySelector<HTMLElement>('[data-testid="capability-test-result"]')!;
    expect(panel.dataset["status"]).toBe("failed");
    expect(panel.textContent).toContain("没有连上");
    expect(panel.querySelector<HTMLElement>('[data-testid="capability-test-error"]')?.dataset["code"]).toBe("exited");
    expect(panel.textContent).toContain("fatal: cannot connect");
    expect(rows(node)[0]?.querySelector('[data-testid="capability-tools"]')?.textContent).toContain("还没测试");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
});

describe("我的能力：测试的结果不串", () => {
  const result = (name: string): McpCapabilityTestDto => ({
    ok: true,
    durationMs: 10,
    server: { name, version: null },
    tools: [],
    error: null,
    capability: mcpCapability({}, { tools: { total: 0, read: 0, write: 0, testedAt: 1 } }),
  });

  it("测试进行中改了连接方式并保存：旧的那次回来就丢掉，不写回结果与列表", async () => {
    const pending = deferred<McpCapabilityTestDto>();
    apiMocks.testMcpCapability.mockReturnValueOnce(pending.promise);
    apiMocks.updateMcpCapability.mockResolvedValue(mcpCapability({ updatedAt: 5 }, { command: "uvx", tools: null }));
    const { node } = await open("/settings/capabilities");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-test"]'));
    expect(node.querySelector<HTMLElement>('[data-testid="capability-test-result"]')?.dataset["status"]).toBe("running");
    const form = await openEdit(node);
    await type('[data-testid="capability-mcp-command"]', "uvx", form);
    apiMocks.listCapabilities.mockResolvedValue(listOf(mcpCapability({ updatedAt: 5 }, { command: "uvx", tools: null }), skillCapability()));
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    await settle();
    expect(node.querySelector('[data-testid="capability-test-result"]')).toBeNull();
    await act(async () => pending.resolve(result("old")));
    await settle();
    expect(node.querySelector('[data-testid="capability-test-result"]')).toBeNull();
    expect(rows(node)[0]?.querySelector('[data-testid="capability-tools"]')?.textContent).toContain("还没测试");
  });

  it("两次测试并发：晚回来的旧那次不盖掉新的", async () => {
    const first = deferred<McpCapabilityTestDto>();
    const second = deferred<McpCapabilityTestDto>();
    apiMocks.testMcpCapability.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    apiMocks.updateMcpCapability.mockResolvedValue(mcpCapability({ updatedAt: 5 }));
    const { node } = await open("/settings/capabilities");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-test"]'));
    // 改了连接方式，前一次作废；再测一次。
    const form = await openEdit(node);
    await type('[data-testid="capability-mcp-command"]', "uvx", form);
    await click(form.querySelector('[data-testid="capability-mcp-submit"]'));
    await settle();
    await click(rows(node)[0]!.querySelector('[data-testid="capability-test"]'));
    await act(async () => second.resolve(result("new-server")));
    await settle();
    await act(async () => first.resolve(result("old-server")));
    await settle();
    const panel = node.querySelector<HTMLElement>('[data-testid="capability-test-result"]')!;
    expect(panel.textContent).toContain("new-server");
    expect(panel.textContent).not.toContain("old-server");
  });
});

describe("我的能力：按项目启用", () => {
  it("逐个项目开关即时保存（整组替换，保留没列出的项目的设置）；「全部项目启用」清空单独设置", async () => {
    apiMocks.listCapabilities.mockResolvedValue(
      listOf(mcpCapability({ projects: { allProjects: false, overrides: [{ projectId: "p-hidden", enabled: false }] } })),
    );
    apiMocks.listRequirementsMappingsVerified.mockResolvedValue({
      items: [mapping("p1", "r1", "local-one"), mapping("p2", "r2", "local-two"), mapping("p2", "r3", "local-two")],
    });
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [{ id: "r1", name: "商城" }, { id: "r2", name: "后台" }], nextCursor: null });
    apiMocks.setCapabilityProjects.mockImplementation(async (_id: string, body: { overrides: { projectId: string; enabled: boolean }[] }) =>
      mcpCapability({ projects: { allProjects: body.overrides.every((item) => item.enabled), overrides: body.overrides } }),
    );
    const { node } = await open("/settings/capabilities");
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("部分项目（1 个关掉）");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-projects"]'));
    const projects = document.querySelector<HTMLElement>('[data-testid="capability-projects-dialog"]')!;
    const projectRows = [...projects.querySelectorAll<HTMLElement>('[data-testid="capability-project-row"]')];
    // 同一个本机项目只列一次；名字用需求服务上的项目名。
    expect(projectRows.map((row) => [row.dataset["projectId"], row.textContent])).toEqual([
      ["p1", "商城"],
      ["p2", "后台"],
    ]);
    expect(projects.textContent).toContain("另有 1 个项目单独关掉了");
    await click(projectRows[1]!.querySelector('[data-testid="capability-project-switch"]'));
    expect(apiMocks.setCapabilityProjects).toHaveBeenLastCalledWith("cap-mcp", {
      overrides: [
        { projectId: "p-hidden", enabled: false },
        { projectId: "p2", enabled: false },
      ],
    });
    await settle();
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("部分项目（2 个关掉）");
    await click(projects.querySelector('[data-testid="capability-projects-all"]'));
    expect(apiMocks.setCapabilityProjects).toHaveBeenLastCalledWith("cap-mcp", { overrides: [] });
    await settle();
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("全部项目");
  });

  it("连着切两个项目：串行发出，每次按最新状态算整组；前一次失败只退回那一个项目，重试在最新状态上重算", async () => {
    apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [mapping("p1", "r1", "one"), mapping("p2", "r2", "two")] });
    const first = deferred<CapabilityDto>();
    const second = deferred<CapabilityDto>();
    apiMocks.setCapabilityProjects.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { node } = await open("/settings/capabilities");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-projects"]'));
    const dialog = document.querySelector<HTMLElement>('[data-testid="capability-projects-dialog"]')!;
    const switches = () => [...dialog.querySelectorAll<HTMLElement>('[data-testid="capability-project-switch"]')];
    await click(switches()[0]);
    await click(switches()[1]);
    // 第二次等第一次回来才发。
    expect(apiMocks.setCapabilityProjects).toHaveBeenCalledTimes(1);
    expect(apiMocks.setCapabilityProjects).toHaveBeenLastCalledWith("cap-mcp", { overrides: [{ projectId: "p1", enabled: false }] });
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("部分项目（2 个关掉）");
    await act(async () => first.reject(new Error("boom")));
    await settle();
    expect(apiMocks.setCapabilityProjects).toHaveBeenCalledTimes(2);
    // p1 退回打开，p2 照旧关掉：第二次按这时的状态发。
    expect(apiMocks.setCapabilityProjects).toHaveBeenLastCalledWith("cap-mcp", { overrides: [{ projectId: "p2", enabled: false }] });
    expect(switches().map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    const p2Only = mcpCapability({ updatedAt: 3, projects: { allProjects: false, overrides: [{ projectId: "p2", enabled: false }] } });
    await act(async () => second.resolve(p2Only));
    await settle();
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("部分项目（1 个关掉）");
    // 重试前一次（关掉 p1）：在最新状态（p2 已关）上重算。
    apiMocks.setCapabilityProjects.mockResolvedValueOnce(
      mcpCapability({ updatedAt: 4, projects: { allProjects: false, overrides: [{ projectId: "p2", enabled: false }, { projectId: "p1", enabled: false }] } }),
    );
    const retry = (toastMocks.error.mock.calls[0]?.[1] as { action?: { onClick(): void } } | undefined)?.action;
    expect(retry).toBeDefined();
    await act(async () => retry!.onClick());
    await settle();
    expect(apiMocks.setCapabilityProjects).toHaveBeenLastCalledWith("cap-mcp", {
      overrides: [
        { projectId: "p2", enabled: false },
        { projectId: "p1", enabled: false },
      ],
    });
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("部分项目（2 个关掉）");
  });

  it("保存失败：回滚并提示", async () => {
    apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [mapping("p1", "r1", "one")] });
    apiMocks.setCapabilityProjects.mockRejectedValue(new Error("boom"));
    const { node } = await open("/settings/capabilities");
    await click(rows(node)[0]!.querySelector('[data-testid="capability-projects"]'));
    const projects = document.querySelector<HTMLElement>('[data-testid="capability-projects-dialog"]')!;
    await click(projects.querySelector('[data-testid="capability-project-switch"]'));
    await settle();
    expect(rows(node)[0]?.querySelector('[data-testid="capability-projects"]')?.textContent).toBe("全部项目");
    expect(projects.querySelector('[data-testid="capability-project-switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(toastMocks.error).toHaveBeenCalled();
  });
});

describe("我的能力：删除", () => {
  it("MCP：确认后删除", async () => {
    apiMocks.removeMcpCapability.mockResolvedValue(undefined);
    const { node } = await open("/settings/capabilities");
    await chooseRowAction(node, "mcp", "删除");
    const confirm = document.querySelector<HTMLElement>('[data-testid="confirm-dialog"]')!;
    expect(confirm.textContent).toContain("删除「db-readonly」？");
    expect(confirm.textContent).toContain("凭据一并删除");
    expect(apiMocks.removeMcpCapability).not.toHaveBeenCalled();
    await click(buttonByText(confirm, "删除"));
    expect(apiMocks.removeMcpCapability).toHaveBeenCalledWith("cap-mcp");
  });

  it("Skill：留下了安装目录时如实告诉是哪个目录（提示，不是错误）", async () => {
    apiMocks.removeSkillCapability.mockResolvedValue({ id: "cap-skill", keptInstallDir: "/elsewhere/commit-style" });
    // 不带 #capability-skills 进来：那样设置页会在找到锚点后（每 100 毫秒找一次）把焦点挪进列表，慢机器上正好关掉刚打开的菜单。
    const { node } = await open("/settings/capabilities");
    await click(segment("capability-view", "Skills", node));
    await chooseRowAction(node, "skill", "删除");
    await click(buttonByText(document.querySelector('[data-testid="confirm-dialog"]')!, "删除"));
    expect(apiMocks.removeSkillCapability).toHaveBeenCalledWith("cap-skill");
    expect(toastMocks.warning).toHaveBeenCalledTimes(1);
    const shown = document.createElement("div");
    const content = toastMocks.warning.mock.calls[0]?.[0] as { props: { children: string } };
    shown.textContent = content.props.children;
    expect(shown.textContent).toContain("安装目录没有删掉：/elsewhere/commit-style");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("Skill：都删掉了就不打扰", async () => {
    apiMocks.removeSkillCapability.mockResolvedValue(null);
    const { node } = await open("/settings/capabilities");
    await click(segment("capability-view", "Skills", node));
    await chooseRowAction(node, "skill", "删除");
    await click(buttonByText(document.querySelector('[data-testid="confirm-dialog"]')!, "删除"));
    expect(apiMocks.removeSkillCapability).toHaveBeenCalled();
    expect(toastMocks.warning).not.toHaveBeenCalled();
  });
});

describe("我的能力：添加 Skill", () => {
  it("git：地址必填，可带分支与子目录；装好后显示名称、说明与正文预览，同名时说明改了名", async () => {
    apiMocks.installSkillCapability.mockResolvedValue(
      skillCapability({ id: "cap-new", name: "commit-style-2", skill: { skillName: "commit-style", description: "写法", preview: "Body line", installDir: "/d" } }),
    );
    const { node } = await open("/settings/capabilities#capability-skills");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-skill-form"]')!;
    await click(segment("capability-skill-source", "git 仓库", form));
    await click(form.querySelector('[data-testid="capability-skill-submit"]'));
    expect(apiMocks.installSkillCapability).not.toHaveBeenCalled();
    expect(form.textContent).toContain("请填写仓库地址");
    await type('[data-testid="capability-skill-git-url"]', "https://example.com/team/skills.git", form);
    await type('[data-testid="capability-skill-git-ref"]', "main", form);
    await type('[data-testid="capability-skill-git-subdir"]', "skills/commit-style", form);
    await click(form.querySelector('[data-testid="capability-skill-submit"]'));
    expect(apiMocks.installSkillCapability).toHaveBeenCalledWith({
      source: "git",
      url: "https://example.com/team/skills.git",
      ref: "main",
      subdir: "skills/commit-style",
    });
    await settle();
    const installed = document.querySelector<HTMLElement>('[data-testid="capability-skill-installed"]')!;
    expect(installed.textContent).toContain("已安装「commit-style-2」");
    expect(installed.textContent).toContain("已经有同名的 Skill");
    expect(installed.textContent).toContain("写法");
    expect(installed.querySelector('[data-testid="capability-skill-preview"]')?.textContent).toBe("Body line");
  });

  it("本地目录：只要求能读；zip：超过 30 MiB 的当场说明，不上传", async () => {
    const { node } = await open("/settings/capabilities#capability-skills");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-skill-form"]')!;
    await click(form.querySelector('[data-testid="capability-skill-submit"]'));
    expect(form.textContent).toContain("请选择或填写文件夹");
    // 本地目录：只读也行，不提 Git（不像代码目录要能读写）。
    await click(buttonByText(form, "手动输入路径"));
    expect(form.textContent).toContain("文件夹的绝对路径");
    await type("#directory-manual", "/Users/me/skills/commit-style", form);
    await settle();
    expect(apiMocks.inspectLocalDir).toHaveBeenCalledWith("/Users/me/skills/commit-style", expect.anything());
    expect(form.textContent).toContain("可以读取");
    expect(form.textContent).not.toContain("Git");
    await click(segment("capability-skill-source", "zip 文件", form));
    const input = form.querySelector<HTMLInputElement>('[data-testid="capability-skill-zip"]')!;
    const big = new File(["x"], "big.zip", { type: "application/zip" });
    Object.defineProperty(big, "size", { value: 31 * 1024 * 1024 });
    Object.defineProperty(input, "files", { value: [big], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await click(form.querySelector('[data-testid="capability-skill-submit"]'));
    expect(apiMocks.installSkillCapability).not.toHaveBeenCalled();
    expect(form.textContent).toContain("超过 30 MiB 的上限");
  });

  it("zip：读成 base64 随请求发出", async () => {
    apiMocks.installSkillCapability.mockResolvedValue(skillCapability({ id: "cap-zip" }));
    const { node } = await open("/settings/capabilities#capability-skills");
    await click(node.querySelector('[data-testid="capability-add"]'));
    const form = document.querySelector<HTMLElement>('[data-testid="capability-skill-form"]')!;
    await click(segment("capability-skill-source", "zip 文件", form));
    const input = form.querySelector<HTMLInputElement>('[data-testid="capability-skill-zip"]')!;
    const file = new File(["PK-zip"], "style.zip", { type: "application/zip" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await click(form.querySelector('[data-testid="capability-skill-submit"]'));
    await settle();
    expect(apiMocks.installSkillCapability).toHaveBeenCalledWith({ source: "zip", fileName: "style.zip", dataBase64: btoa("PK-zip") });
  });
});

describe("能力 › Codex 自带", () => {
  it("Skills、MCP 两个旧页面的页头写明只对 Codex 生效，并能跳到「我的能力」", async () => {
    for (const path of ["/settings/skills", "/settings/mcp"]) {
      const current = await open(path);
      const note = current.node.querySelector('[data-testid="codex-only-note"]');
      expect(note?.textContent).toContain("写入 Codex 的配置");
      expect(note?.textContent).toContain("只对 Codex 生效；想让各家 Agent 都能用，在「我的能力」里添加");
      expect(note?.textContent).toContain("我的能力");
      await click(note?.querySelector('[data-testid="codex-only-link"]'));
      expect(current.pathname()).toBe("/settings/capabilities");
      await current.unmount();
      harness = null;
    }
  });
});
