import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  CodexTransportFactory,
  JsonRpcId,
  JsonValue,
  RpcConnection,
  RpcInbound,
  RpcRequestOptions,
  RuntimeEventDraft,
  RuntimeManagedSkill,
  RuntimeSkillMount,
  StartThreadInput,
  StartThreadResult,
  StartTurnInput,
  StartTurnResult,
} from "@suduo/client-contracts";
import { CapabilityStore } from "../src/application/capabilities/capability-store.js";
import { ClaudeSkillPlugins, claudeSkillSetKey } from "../src/application/capabilities/claude-skill-plugins.js";
import { SkillMountService, withSkillCatalog, withSkillToolNames, withSkillTools } from "../src/application/capabilities/skill-mount.js";
import { withSkillTools as withSkillToolHost } from "../src/application/capabilities/skill-tools.js";
import { RuntimeSupervisor, toolServerTools } from "../src/application/runtime-supervisor.js";
import { SessionService } from "../src/application/session-service.js";
import { sharedWorkspace } from "../src/application/workspace-context.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { CapabilityRepository } from "../src/infrastructure/db/repositories/capability-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import type { McpToolHost } from "../src/infrastructure/mcp/mcp-endpoint.js";
import { ToolTokenRegistry, type ToolGrant } from "../src/infrastructure/mcp/tool-tokens.js";
import { claudeWriteProtectRules } from "../src/infrastructure/runtime/claude/claude-permissions.js";
import { ClaudeRuntime, type ClaudeSdk } from "../src/infrastructure/runtime/claude/claude-runtime.js";
import { CodexRuntime } from "../src/infrastructure/runtime/codex/codex-runtime.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";

/** 能力层 C1-3：Skills 按会话挂到各家 Agent（技术设计 D-T14；2026-10-12 实测结论）。 */

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "suduo-skill-mount-")));
  dirs.push(dir);
  return dir;
}

/** 在能力库里放一个 Skill（SKILL.md + 附属文件），返回安装目录。 */
function writeSkill(skillsRoot: string, name: string, extra: Record<string, string> = {}, skillName = name): string {
  const dir = join(skillsRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${skillName}\ndescription: ${name} 的用途\n---\n\n# ${name}\n\n${name.toUpperCase()}_BODY\n`);
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

/** 真实的能力库（迁移 027）+ 两个项目 + 三个 Skill 与一个 MCP：beta 在 p-shop 里关掉了。 */
function library() {
  const dir = tempDir();
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  cleanups.push(() => database.close());
  const projects = new ProjectRepository(database);
  const shop = projects.create({ id: "p-shop", name: "shop", rootPath: join(dir, "shop"), rootPathKey: join(dir, "shop"), now: 1 });
  const admin = projects.create({ id: "p-admin", name: "admin", rootPath: join(dir, "admin"), rootPathKey: join(dir, "admin"), now: 1 });
  const rootDir = join(dir, "capabilities");
  const skillsRoot = join(rootDir, "skills");
  const store = new CapabilityStore({
    repository: new CapabilityRepository(database),
    secrets: new LocalSecretStore(join(dir, "secrets", "access.json"), Date.now, () => undefined),
    projectExists: (id) => projects.getById(id) !== null,
    rootDir,
  });
  const source = { type: "folder" as const, location: "/src", ref: null, subdir: null };
  const add = (name: string, extra: Record<string, string> = {}) =>
    store.addSkill({ name, skillName: name, description: `${name} 的用途`, preview: "", installDir: writeSkill(skillsRoot, name, extra), source });
  const alpha = add("alpha", { "reference.md": "REFERENCE_MARKER\n", "scripts/check.sh": "echo ok\n" });
  const beta = add("beta");
  const gamma = add("gamma");
  store.setProjects(beta.id, { overrides: [{ projectId: shop.id, enabled: false }] });
  store.setProjects(gamma.id, { overrides: [{ projectId: admin.id, enabled: false }] });
  store.createMcp({ name: "db", config: { transport: "http", url: "https://mcp.example.test" } });
  const logs: Record<string, unknown>[] = [];
  const mounts = new SkillMountService({ capabilities: () => store.list(), skillsRoot, log: (line) => logs.push(line) });
  return { dir, database, projects, shop, admin, rootDir, skillsRoot, store, mounts, alpha, beta, gamma, logs };
}

const session = (over: Partial<{ id: string; projectId: string; kind: "normal" | "room_task"; agentId: string; locale: "zh-CN" | "en"; approvalMode: string }> = {}) => ({
  id: "s-1",
  projectId: "p-shop",
  kind: "normal" as const,
  agentId: "codex",
  locale: "zh-CN" as const,
  approvalMode: "ask",
  ...over,
});

const names = (skills: readonly RuntimeManagedSkill[] | undefined) => (skills ?? []).map((skill) => skill.name);

describe("组装：本会话启用的 Skill 集合", () => {
  it("按项目启用（没单独设置的启用）；Codex / Claude 原生，ACP 降级；MCP 不算", () => {
    const lib = library();
    const codex = lib.mounts.assemble(session());
    expect(codex?.support).toBe("native");
    expect(names(codex?.enabled)).toEqual(["alpha", "gamma"]);
    expect(names(codex?.mount?.disabled)).toEqual(["beta"]);
    expect(codex?.mount?.root).toBe(lib.skillsRoot);
    expect(codex?.enabled[0]).toMatchObject({ id: lib.alpha.id, skillName: "alpha", description: "alpha 的用途", dir: join(lib.skillsRoot, "alpha") });
    expect(names(lib.mounts.assemble(session({ projectId: "p-admin" }))?.enabled)).toEqual(["alpha", "beta"]);
    expect(lib.mounts.assemble(session({ agentId: "claude-code" }))?.support).toBe("native");
    expect(lib.mounts.assemble(session({ agentId: "opencode" }))?.support).toBe("degraded");
    expect(lib.logs.at(-1)).toMatchObject({ event: "skills.mounted", sessionId: "s-1", agent: "opencode", support: "degraded", enabled: 2, disabled: 1 });
  });

  it("房间会话不挂（R7）：启用为空、能力库里的全部关掉；会话详情标「房间」", () => {
    const lib = library();
    const room = lib.mounts.assemble(session({ kind: "room_task", agentId: "codex" }));
    expect(room?.support).toBeNull();
    expect(room?.enabled).toEqual([]);
    expect(names(room?.mount?.disabled)).toEqual(["alpha", "beta", "gamma"]);
    expect(lib.mounts.sessionCapabilities(session({ kind: "room_task" }))).toEqual({ skills: [], skillsNote: "room" });
  });

  it("只读档也挂；Claude 只读档里 Skill 工具禁用，会话详情如实标注", () => {
    const lib = library();
    const readonly = lib.mounts.assemble(session({ agentId: "claude-code", approvalMode: "readonly" }));
    expect(names(readonly?.enabled)).toEqual(["alpha", "gamma"]);
    const dto = lib.mounts.sessionCapabilities(session({ agentId: "claude-code", approvalMode: "readonly" }));
    expect(dto.skillsNote).toBe("readonly");
    expect(dto.skills.map((skill) => [skill.name, skill.support])).toEqual([["alpha", "native"], ["gamma", "native"]]);
    expect(lib.mounts.sessionCapabilities(session({ agentId: "codex", approvalMode: "readonly" })).skillsNote).toBeNull();
    expect(lib.mounts.sessionCapabilities(session({ id: "s-acp", agentId: "opencode" })).skills.map((skill) => skill.support)).toEqual(["degraded", "degraded"]);
  });

  it("会话详情按最近一次挂载给出（之后改了启用，要到续接才生效）", () => {
    const lib = library();
    lib.mounts.assemble(session());
    lib.store.setProjects(lib.alpha.id, { overrides: [{ projectId: "p-shop", enabled: false }] });
    expect(lib.mounts.sessionCapabilities(session()).skills.map((skill) => skill.name)).toEqual(["alpha", "gamma"]);
    expect(names(lib.mounts.enabledFor(session()))).toEqual(["gamma"]);
    expect(names(lib.mounts.assemble(session())?.enabled)).toEqual(["gamma"]);
  });

  it("能力库没有 Skill 不挂；安装目录没了的跳过；读不了能力库不拦开会话", () => {
    const lib = library();
    rmSync(join(lib.skillsRoot, "gamma"), { recursive: true });
    expect(names(lib.mounts.assemble(session())?.enabled)).toEqual(["alpha"]);
    const empty = new SkillMountService({ capabilities: () => [], skillsRoot: lib.skillsRoot, log: () => undefined });
    expect(empty.assemble(session())).toMatchObject({ support: "native", enabled: [], mount: null });
    const broken = new SkillMountService({ capabilities: () => { throw new Error("db closed"); }, skillsRoot: lib.skillsRoot, log: () => undefined });
    expect(broken.assemble(session())).toBeNull();
  });

  it("ACP 降级：工具清单加 skill_list / skill_read、开场说明列出 Skill；没有启用的 Skill 或不是 ACP 时不加", () => {
    const lib = library();
    const acp = lib.mounts.assemble(session({ agentId: "opencode" }));
    const tools = withSkillTools([{ name: "suduo_requirement_get", description: "", inputSchema: {} }], acp, "zh-CN");
    expect(tools?.map((tool) => tool.name)).toEqual(["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"]);
    const instructions = withSkillCatalog("需求卡", acp, "zh-CN")!;
    expect(instructions.startsWith("需求卡\n\n本会话可用的 Skills")).toBe(true);
    expect(instructions).toContain("- alpha：alpha 的用途");
    expect(instructions).toContain("skill_read");
    expect(withSkillCatalog(undefined, lib.mounts.assemble(session({ agentId: "opencode" })), "en")).toContain("Skills available in this session");
    const codex = lib.mounts.assemble(session());
    expect(withSkillTools(undefined, codex, "zh-CN")).toBeUndefined();
    expect(withSkillCatalog("需求卡", codex, "zh-CN")).toBe("需求卡");
    const room = lib.mounts.assemble(session({ agentId: "opencode", kind: "room_task" }));
    expect(withSkillTools([], room, "zh-CN")).toEqual([]);
    // 续接：换上这次该有的
    expect(withSkillToolNames(["suduo_requirement_get"], acp)).toEqual(["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"]);
    expect(withSkillToolNames(["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"], room)).toEqual(["suduo_requirement_get"]);
    expect(withSkillToolNames(null, acp)).toBeNull();
  });
});

/** 记下建线程 / 续接参数的假运行时。 */
class RecordingRuntime implements AgentRuntime {
  readonly runtimeKind: string;
  readonly supportsToolServer = true;
  readonly inputs: StartThreadInput[] = [];
  constructor(readonly runtimeId: string, readonly agentId: string) {
    this.runtimeKind = runtimeId;
  }
  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    this.inputs.push(input);
    const thread = { threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: "t-" + String(this.inputs.length) }, role: "primary", metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    return { turnRef: { threadId: input.threadRef.threadId, turnId: "turn-1" }, acceptedAt: 1 };
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

function sessionsStack() {
  const lib = library();
  const sessions = new SessionRepository(lib.database);
  const threads = new SessionThreadRepository(lib.database);
  const codex = new RecordingRuntime("codex-local", "codex");
  const acp = new RecordingRuntime("acp-opencode", "opencode");
  const registry = new RuntimeRegistry();
  registry.register(codex);
  registry.register(acp);
  const tokens = new ToolTokenRegistry();
  const supervisor = new RuntimeSupervisor(registry, {}, { tokens, url: () => "http://127.0.0.1:1/mcp" });
  supervisor.setSkillMounts(lib.mounts);
  const service = new SessionService(lib.database, lib.projects, sessions, threads, supervisor);
  service.setCapabilities((record) => lib.mounts.sessionCapabilities(record));
  const setup = { developerInstructions: "需求卡", dynamicTools: [{ name: "suduo_requirement_get", description: "读需求", inputSchema: { type: "object" } }] };
  return { ...lib, sessions, threads, codex, acp, supervisor, service, setup, tokens };
}

describe("监督器：建线程、续接时组装并交给运行时", () => {
  it("Codex：带 skills（启用 / 没启用的）；不加降级工具、不改开场说明；会话详情列出本会话的 Skill", async () => {
    const stack = sessionsStack();
    const created = await stack.service.create(stack.shop.id, { title: "t", agentId: "codex" }, stack.setup, { locale: "zh-CN" });
    const input = stack.codex.inputs[0]!;
    expect(names(input.skills?.enabled)).toEqual(["alpha", "gamma"]);
    expect(names(input.skills?.disabled)).toEqual(["beta"]);
    expect(input.developerInstructions).toBe("需求卡");
    expect(input.toolServer?.tools).toEqual(["requirement_get"]);
    expect(stack.service.get(created.id).capabilities).toEqual({
      skills: [
        { capabilityId: stack.alpha.id, name: "alpha", skillName: "alpha", description: "alpha 的用途", support: "native" },
        { capabilityId: stack.gamma.id, name: "gamma", skillName: "gamma", description: "gamma 的用途", support: "native" },
      ],
      skillsNote: null,
    });
  });

  it("ACP：令牌授予 skill_list / skill_read、开场说明列出 Skill；续接时按当时的启用换上或拿掉", async () => {
    const stack = sessionsStack();
    const created = await stack.service.create(stack.shop.id, { title: "t", agentId: "opencode" }, stack.setup, { locale: "zh-CN" });
    const input = stack.acp.inputs[0]!;
    expect(input.toolServer?.tools).toEqual(["requirement_get", "skill_list", "skill_read"]);
    expect(stack.tokens.resolve(input.toolServer!.token)?.toolNames).toEqual(["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"]);
    expect(input.developerInstructions).toContain("- alpha：alpha 的用途");
    expect(input.developerInstructions).not.toContain("beta");
    const binding = stack.threads.getPrimary(created.id)!;
    expect(toolServerTools(binding.metadata)).toEqual(["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"]);
    // 这个项目里把 Skill 全关了：续接时令牌里不再有这两个工具
    for (const skill of [stack.alpha, stack.gamma]) stack.store.setProjects(skill.id, { overrides: [{ projectId: stack.shop.id, enabled: false }] });
    const record = stack.sessions.getById(created.id)!;
    // 像本机服务重启后那样续接
    stack.supervisor.markUnavailable("acp-opencode");
    await stack.supervisor.ensureReady({ session: record, workspace: sharedWorkspace(stack.projects.getById(stack.shop.id)!, created.id), binding });
    const resumed = stack.acp.inputs[1]!;
    expect(resumed.mode).toBe("resume");
    expect(resumed.toolServer?.tools).toEqual(["requirement_get"]);
    expect(resumed.skills?.enabled).toEqual([]);
  });

  it("房间任务会话：不挂 Skill、不加降级工具（R7）", async () => {
    const stack = sessionsStack();
    const created = await stack.service.create(stack.shop.id, { title: "t", agentId: "opencode" }, stack.setup, { kind: "room_task", locale: "zh-CN" });
    const input = stack.acp.inputs[0]!;
    expect(input.toolServer?.tools).toEqual(["requirement_get"]);
    expect(input.developerInstructions).toBe("需求卡");
    expect(input.skills?.enabled).toEqual([]);
    expect(stack.service.get(created.id).capabilities).toEqual({ skills: [], skillsNote: "room" });
  });
});

/** 只够 Codex 运行时挂 Skill 用的假连接。 */
class FakeCodexConnection implements RpcConnection {
  readonly transportKind = "stdio" as const;
  readonly requests: Array<{ method: string; params: JsonValue | undefined }> = [];
  skills: JsonValue[] = [];
  failExtraRoots = false;
  constructor(readonly connectionId = "fake-connection") {}
  async request(method: string, params: JsonValue | undefined, options: RpcRequestOptions): Promise<JsonValue> {
    void options;
    this.requests.push({ method, params });
    if (method === "initialize") return { userAgent: "fake" };
    if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread-1" } };
    if (method === "skills/extraRoots/set" && this.failExtraRoots) throw new Error("extraRoots rejected");
    if (method === "skills/list") return { data: [{ cwd: "/repo", skills: this.skills, errors: [] }] };
    return {};
  }
  async respond(id: JsonRpcId, result: JsonValue): Promise<void> {
    void id;
    void result;
  }
  async respondError(): Promise<void> {}
  async notify(): Promise<void> {}
  async *messages(): AsyncIterable<RpcInbound> {
    yield* [];
  }
  async close(): Promise<void> {}
  of(method: string) {
    return this.requests.filter((request) => request.method === method);
  }
}

function codexRuntime(...connections: FakeCodexConnection[]): CodexRuntime {
  const queue = [...connections];
  const transport: CodexTransportFactory = {
    kind: "stdio",
    connect: async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("unexpected connection");
      return next;
    },
  };
  return new CodexRuntime({ transport, codexBin: "fake-codex" });
}

function mountOf(skillsRoot: string, enabled: string[], disabled: string[]): RuntimeSkillMount {
  const skill = (name: string): RuntimeManagedSkill => ({ id: "cap-" + name, name, skillName: name, description: name, dir: join(skillsRoot, name) });
  return { root: skillsRoot, enabled: enabled.map(skill), disabled: disabled.map(skill) };
}

const threadInput = (skills: RuntimeSkillMount | undefined, mode: "create" | "resume" = "create"): StartThreadInput => {
  const base = { sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" as const, ...(skills === undefined ? {} : { skills }) };
  return mode === "create" ? { mode: "create", ...base } : { mode: "resume", threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-1" }, ...base };
};

const threadConfigOf = (connection: FakeCodexConnection, method: "thread/start" | "thread/resume", index = 0) =>
  ((connection.of(method)[index]?.params as Record<string, JsonValue>)["config"] ?? null) as Record<string, JsonValue> | null;

describe("Codex：登记能力库根目录 + 按 SKILL.md 路径关掉没启用的", () => {
  it("线程配置里 skills.config 按路径关掉（不用 name）；extraRoots 与个人根并存", async () => {
    const root = tempDir();
    for (const name of ["alpha", "beta"]) writeSkill(root, name);
    const connection = new FakeCodexConnection();
    const runtime = codexRuntime(connection);
    await runtime.setExtraSkillRoots(["/home/me/.codex/skills"]);
    await runtime.startThread(threadInput(mountOf(root, ["alpha"], ["beta"])));
    expect(connection.of("skills/extraRoots/set").at(-1)?.params).toEqual({ extraRoots: ["/home/me/.codex/skills", root].sort() });
    const registered = connection.of("skills/extraRoots/set").length;
    expect(threadConfigOf(connection, "thread/start")).toEqual({ skills: { config: [{ path: join(root, "beta", "SKILL.md"), enabled: false }] } });
    // 续接同样带（resume 时改 skills.config 生效，实测）；根目录已登记不重复下发
    await runtime.startThread(threadInput(mountOf(root, ["alpha"], ["beta"]), "resume"));
    expect(threadConfigOf(connection, "thread/resume")).toEqual({ skills: { config: [{ path: join(root, "beta", "SKILL.md"), enabled: false }] } });
    expect(connection.of("skills/extraRoots/set")).toHaveLength(registered);
    // 个人根改了：整组下发时能力库的根还在
    await runtime.setExtraSkillRoots(["/other/skills"]);
    expect(connection.of("skills/extraRoots/set").at(-1)?.params).toEqual({ extraRoots: ["/other/skills", root].sort() });
  });

  it("全部启用时不下发 skills.config；没有 Skill 时不登记目录；登记失败不拦建线程", async () => {
    const root = tempDir();
    writeSkill(root, "alpha");
    const connection = new FakeCodexConnection();
    const runtime = codexRuntime(connection);
    await runtime.startThread(threadInput({ root, enabled: [], disabled: [] }));
    expect(connection.of("skills/extraRoots/set")).toHaveLength(0);
    await runtime.startThread(threadInput(mountOf(root, ["alpha"], [])));
    expect(threadConfigOf(connection, "thread/start", 1)).toBeNull();
    expect(connection.of("skills/extraRoots/set").map((request) => request.params)).toEqual([{ extraRoots: [root] }]);

    const failing = new FakeCodexConnection();
    failing.failExtraRoots = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(() => warn.mockRestore());
    const second = codexRuntime(failing);
    await expect(second.startThread(threadInput(mountOf(root, ["alpha"], [])))).resolves.toBeDefined();
    expect(failing.of("thread/start")).toHaveLength(1);
    expect(warn.mock.calls.some(([line]) => String(line).includes("codex.skill_roots_failed"))).toBe(true);
  });

  it("重连后重放能力库的根目录；skills/list（「Codex 自带」页）不列能力库里的 Skill", async () => {
    const root = tempDir();
    writeSkill(root, "alpha");
    const first = new FakeCodexConnection("c-1");
    const second = new FakeCodexConnection("c-2");
    second.skills = [
      { name: "alpha", description: "x", path: join(root, "alpha", "SKILL.md"), scope: "user", enabled: true },
      { name: "mine", description: "y", path: "/home/me/.codex/skills/mine/SKILL.md", scope: "user", enabled: true },
    ];
    const runtime = codexRuntime(first, second);
    await runtime.startThread(threadInput(mountOf(root, ["alpha"], [])));
    await runtime.restartConnection("egress proxy settings changed");
    const listed = await runtime.listSkills("/repo");
    expect(second.of("skills/extraRoots/set").map((request) => request.params)).toEqual([{ extraRoots: [root] }]);
    expect(listed.map((skill) => skill.name)).toEqual(["mine"]);
  });
});

describe("Claude：按启用集合生成本地插件目录", () => {
  function pluginsSetup(link?: (target: string, path: string) => void) {
    const dir = tempDir();
    const skillsRoot = join(dir, "capabilities", "skills");
    const alpha = writeSkill(skillsRoot, "alpha", { "reference.md": "REF" });
    const beta = writeSkill(skillsRoot, "beta");
    const logs: Record<string, unknown>[] = [];
    const pluginsDir = join(dir, "capabilities", "claude-plugins");
    const plugins = new ClaudeSkillPlugins({ dir: pluginsDir, log: (line) => logs.push(line), ...(link === undefined ? {} : { link }) });
    const skill = (name: string, path: string): RuntimeManagedSkill => ({ id: "cap-" + name, name, skillName: name, description: "", dir: path });
    return { dir, skillsRoot, pluginsDir, plugins, logs, alpha: skill("alpha", alpha), beta: skill("beta", beta) };
  }

  it("目录结构：plugin.json 的 name 为 suduo、skills/<名> 软链到能力库；同一集合复用；不再用时删掉（能力库不动）", () => {
    const context = pluginsSetup();
    const lease = context.plugins.acquire([context.alpha, context.beta])!;
    expect(lease.path).toBe(join(context.pluginsDir, claudeSkillSetKey([context.alpha, context.beta])));
    expect(JSON.parse(readFileSync(join(lease.path, ".claude-plugin", "plugin.json"), "utf8"))).toMatchObject({ name: "suduo" });
    expect(lstatSync(join(lease.path, "skills", "alpha")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(lease.path, "skills", "alpha"))).toBe(context.alpha.dir);
    expect(readFileSync(join(lease.path, "skills", "alpha", "reference.md"), "utf8")).toBe("REF");
    expect(lease.directories).toEqual(expect.arrayContaining([lease.path, context.alpha.dir, context.beta.dir]));
    // 顺序不同也是同一集合
    const again = context.plugins.acquire([context.beta, context.alpha])!;
    expect(again.path).toBe(lease.path);
    const other = context.plugins.acquire([context.alpha])!;
    expect(other.path).not.toBe(lease.path);
    expect(context.plugins.activeSets()).toBe(2);
    lease.release();
    lease.release();
    expect(existsSync(lease.path)).toBe(true);
    again.release();
    expect(existsSync(lease.path)).toBe(false);
    other.release();
    expect(context.plugins.activeSets()).toBe(0);
    expect(readFileSync(join(context.alpha.dir, "reference.md"), "utf8")).toBe("REF");
    expect(existsSync(join(context.beta.dir, "SKILL.md"))).toBe(true);
    expect(context.plugins.acquire([])).toBeNull();
  });

  it("建不了链接（Windows 无权限）时退回复制并记日志；本机服务启动时清掉上次留下的集合目录", () => {
    const context = pluginsSetup(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
    });
    const lease = context.plugins.acquire([context.alpha])!;
    expect(lstatSync(join(lease.path, "skills", "alpha")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(lease.path, "skills", "alpha", "SKILL.md"), "utf8")).toContain("ALPHA_BODY");
    expect(context.logs).toContainEqual(expect.objectContaining({ event: "skills.claude_plugin_copy_fallback", capabilityId: "cap-alpha" }));
    // 上次进程留下的（含软链）：新实例清掉，能力库不动
    const stale = join(context.pluginsDir, "stale");
    mkdirSync(join(stale, "skills"), { recursive: true });
    symlinkSync(context.beta.dir, join(stale, "skills", "beta"));
    new ClaudeSkillPlugins({ dir: context.pluginsDir, log: () => undefined });
    expect(existsSync(context.pluginsDir)).toBe(false);
    expect(existsSync(join(context.beta.dir, "SKILL.md"))).toBe(true);
  });

  /** 记下查询参数的假 SDK：测试往查询里推 SDK 消息（回合结束等）。 */
  class MiniQuery {
    closed = false;
    private readonly queue: unknown[] = [];
    private wake: (() => void) | null = null;
    constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
      void (async () => {
        for await (const message of prompt) void message;
      })();
    }
    emit(value: unknown): void {
      this.queue.push(value);
      this.wake?.();
    }
    asQuery(): Query {
      const generator = (async function* (self: MiniQuery) {
        for (;;) {
          const next = self.queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (self.closed) return;
          await new Promise<void>((resolve) => (self.wake = resolve));
        }
      })(this);
      return Object.assign(generator, {
        close: () => {
          this.closed = true;
          this.wake?.();
        },
        setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        applyFlagSettings: async () => undefined,
        interrupt: async () => undefined,
      }) as unknown as Query;
    }
  }

  function claudeSetup(plugins: ClaudeSkillPlugins, writeProtectedDirs?: string[]) {
    const queries: MiniQuery[] = [];
    const sdk: ClaudeSdk = {
      query: ({ prompt, options }) => {
        const query = new MiniQuery(options, prompt);
        queries.push(query);
        return query.asQuery();
      },
      sessionExists: async () => false,
    };
    const runtime = new ClaudeRuntime({
      resolveExecutable: () => "/usr/local/bin/claude",
      env: () => ({ PATH: "/bin" }),
      sdk,
      skillPlugins: plugins,
      ...(writeProtectedDirs === undefined ? {} : { writeProtectedDirs }),
      log: () => undefined,
    });
    const events: RuntimeEventDraft[] = [];
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    void (async () => {
      for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
    })();
    return { runtime, queries, events };
  }

  const success = { type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} };

  const turn = (threadRef: StartThreadResult["primaryThread"]["threadRef"]) => ({
    sessionId: "s-1",
    threadRef,
    clientTurnId: "c",
    input: [{ type: "text" as const, text: "hi" }],
    projectRoot: "/repo",
    workspaceRoots: ["/repo"],
    approvalMode: "ask" as const,
  });

  it("query 传 plugins 与 additionalDirectories；续接时集合变了，下个回合重启查询换插件目录；查询关掉时释放", async () => {
    const context = pluginsSetup();
    const { runtime, queries, events } = claudeSetup(context.plugins);
    const mount: RuntimeSkillMount = { root: context.skillsRoot, enabled: [context.alpha], disabled: [context.beta] };
    const started = await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", skills: mount });
    const threadRef = started.primaryThread.threadRef;
    await runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(queries).toHaveLength(1));
    const first = queries[0]!.options;
    const pluginPath = join(context.pluginsDir, claudeSkillSetKey([context.alpha]));
    expect(first.plugins).toEqual([{ type: "local", path: pluginPath, skipMcpDiscovery: true }]);
    expect(first.additionalDirectories).toEqual(expect.arrayContaining([pluginPath, context.alpha.dir]));
    expect(first.additionalDirectories).not.toContain(context.beta.dir);
    expect(existsSync(join(pluginPath, "skills", "alpha", "SKILL.md"))).toBe(true);
    queries[0]!.emit(success);
    await vi.waitFor(() => expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1));

    // 续接时重新组装：beta 也启用了 → 下个回合重启查询（续接不丢历史），换成新集合的插件目录，旧目录没人用了就删
    await runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", skills: { ...mount, enabled: [context.alpha, context.beta], disabled: [] } });
    await runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(queries).toHaveLength(2));
    expect(queries[0]!.closed).toBe(true);
    const nextPath = join(context.pluginsDir, claudeSkillSetKey([context.alpha, context.beta]));
    expect(queries[1]!.options.plugins).toEqual([{ type: "local", path: nextPath, skipMcpDiscovery: true }]);
    expect(existsSync(pluginPath)).toBe(false);
    expect(context.plugins.activeSets()).toBe(1);
    runtime.close();
    expect(context.plugins.activeSets()).toBe(0);
    expect(existsSync(nextPath)).toBe(false);
    expect(existsSync(join(context.alpha.dir, "SKILL.md"))).toBe(true);
  });

  it("拒写规则：改文件的四个工具各一条，// 绝对路径、glob 特殊字符换成 ?、Windows 盘符", () => {
    expect(claudeWriteProtectRules(["/data/capabilities/skills/"])).toEqual([
      "Edit(//data/capabilities/skills/**)",
      "Write(//data/capabilities/skills/**)",
      "MultiEdit(//data/capabilities/skills/**)",
      "NotebookEdit(//data/capabilities/skills/**)",
    ]);
    expect(claudeWriteProtectRules(["/Users/me/data [1] (x86)/a*b{1,2}/!#?/claude-plugins"])[0]).toBe("Edit(//Users/me/data ?1? ?x86?/a?b?1,2?/???/claude-plugins/**)");
    expect(claudeWriteProtectRules(["C:\\Users\\me\\SuDuo\\capabilities\\skills"])[1]).toBe("Write(//c/Users/me/SuDuo/capabilities/skills/**)");
    expect(claudeWriteProtectRules([])).toEqual([]);
  });

  it("各档位的查询都带 Skill 目录的拒写规则（原路径与真实路径），读不拦", async () => {
    const context = pluginsSetup();
    // 数据目录经过软链：两种写法都拒
    const linkedRoot = join(context.dir, "linked-capabilities");
    symlinkSync(join(context.dir, "capabilities"), linkedRoot);
    const dirs = [join(linkedRoot, "skills"), join(linkedRoot, "claude-plugins")];
    mkdirSync(join(context.dir, "capabilities", "claude-plugins"), { recursive: true });
    const { runtime, queries } = claudeSetup(context.plugins, dirs);
    const mount: RuntimeSkillMount = { root: context.skillsRoot, enabled: [context.alpha], disabled: [] };
    const modes = ["ask", "auto", "full", "readonly"] as const;
    for (const [index, mode] of modes.entries()) {
      const started = await runtime.startThread({ mode: "create", sessionId: "s-" + mode, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: mode, skills: mount });
      await runtime.startTurn({ ...turn(started.primaryThread.threadRef), sessionId: "s-" + mode, approvalMode: mode });
      await vi.waitFor(() => expect(queries).toHaveLength(index + 1));
      const disallowed = queries[index]!.options.disallowedTools ?? [];
      for (const dir of [...dirs, context.skillsRoot, join(context.dir, "capabilities", "claude-plugins")]) {
        for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) expect(disallowed).toContain(`${tool}(/${dir}/**)`);
      }
      expect(disallowed.some((rule) => rule.startsWith("Read(") && rule.includes("capabilities"))).toBe(false);
    }
    runtime.close();
  });

  it("没有启用的 Skill 不传 plugins / additionalDirectories", async () => {
    const context = pluginsSetup();
    const { runtime, queries } = claudeSetup(context.plugins);
    const started = await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", skills: { root: context.skillsRoot, enabled: [], disabled: [context.alpha] } });
    await runtime.startTurn(turn(started.primaryThread.threadRef));
    await vi.waitFor(() => expect(queries).toHaveLength(1));
    expect(queries[0]!.options.plugins).toBeUndefined();
    expect(queries[0]!.options.additionalDirectories).toBeUndefined();
    runtime.close();
  });
});

describe("ACP 降级：skill_list / skill_read", () => {
  function toolsSetup() {
    const lib = library();
    const inner: McpToolHost & { calls: string[] } = {
      calls: [],
      listTools: () => [{ name: "requirement_get", description: "读需求", inputSchema: { type: "object" } }],
      async callTool(_grant, name) {
        this.calls.push(name);
        return { content: [{ type: "text", text: "inner:" + name }], isError: false };
      },
    };
    const sessions = new Map([
      ["s-acp", session({ id: "s-acp", agentId: "opencode" })],
      ["s-room", session({ id: "s-room", agentId: "opencode", kind: "room_task" })],
      ["s-en", session({ id: "s-en", agentId: "opencode", locale: "en" })],
    ]);
    const host = withSkillToolHost(inner, {
      session: (id) => sessions.get(id) ?? null,
      enabled: (record) => lib.mounts.enabledFor(record),
      skillsRoot: lib.skillsRoot,
      log: () => undefined,
    });
    const grant = (sessionId: string, toolNames = ["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"]): ToolGrant => ({ sessionId, toolNames, toolTimeoutSec: 600 });
    const call = async (sessionId: string, name: string, args: Record<string, unknown> = {}) => {
      const result = await host.callTool(grant(sessionId), name, args, { requestKey: "k", signal: new AbortController().signal });
      return { text: result.content.map((item) => (item.type === "text" ? item.text : "")).join(""), isError: result.isError };
    };
    return { ...lib, inner, host, grant, call };
  }

  it("工具清单：授予了才列出，标只读；没授予时原样交给会话工具服务", async () => {
    const context = toolsSetup();
    expect(context.host.listTools(context.grant("s-acp"))).toEqual([
      { name: "requirement_get", description: "读需求", inputSchema: { type: "object" } },
      expect.objectContaining({ name: "skill_list", annotations: { readOnlyHint: true } }),
      expect.objectContaining({ name: "skill_read", annotations: { readOnlyHint: true }, inputSchema: expect.objectContaining({ required: ["name"] }) }),
    ]);
    expect(context.host.listTools(context.grant("s-acp", ["suduo_requirement_get"])).map((tool) => tool.name)).toEqual(["requirement_get"]);
    const result = await context.host.callTool(context.grant("s-acp", ["suduo_requirement_get"]), "skill_list", {}, { requestKey: "k", signal: new AbortController().signal });
    expect(result.content).toEqual([{ type: "text", text: "inner:skill_list" }]);
    expect((await context.call("s-acp", "requirement_get")).text).toBe("inner:requirement_get");
    expect(context.inner.calls).toEqual(["skill_list", "requirement_get"]);
  });

  it("skill_list 列本会话启用的；skill_read 读 SKILL.md 全文与附属文件清单、读附属文件、读子目录", async () => {
    const context = toolsSetup();
    const list = await context.call("s-acp", "skill_list");
    expect(list.isError).toBe(false);
    expect(list.text).toContain("本会话可用的 Skills（2 个）");
    expect(list.text).toContain("- alpha：alpha 的用途（附属文件 2 个）");
    expect(list.text).toContain("- gamma：gamma 的用途");
    expect(list.text).not.toContain("beta");
    const read = await context.call("s-acp", "skill_read", { name: "alpha" });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("ALPHA_BODY");
    expect(read.text).toContain("附属文件：");
    expect(read.text).toContain("- reference.md");
    expect(read.text).toContain("- scripts/check.sh");
    expect((await context.call("s-acp", "skill_read", { name: "suduo:alpha", file: "reference.md" })).text).toContain("REFERENCE_MARKER");
    expect((await context.call("s-acp", "skill_read", { name: "alpha", file: "scripts" })).text).toContain("- check.sh");
    expect((await context.call("s-en", "skill_list")).text).toContain("Skills available in this session (2)");
  });

  it("越界一律不读：.. 与绝对路径、指到目录外的软链、没启用的 Skill；房间会话不给", async () => {
    const context = toolsSetup();
    const escape = await context.call("s-acp", "skill_read", { name: "alpha", file: "../beta/SKILL.md" });
    expect(escape).toMatchObject({ isError: true });
    expect(escape.text).toContain("不能含 ..");
    expect((await context.call("s-acp", "skill_read", { name: "alpha", file: join(context.skillsRoot, "beta", "SKILL.md") })).isError).toBe(true);
    writeFileSync(join(context.dir, "secret.txt"), "TOP_SECRET");
    symlinkSync(join(context.dir, "secret.txt"), join(context.skillsRoot, "alpha", "leak.txt"));
    const leak = await context.call("s-acp", "skill_read", { name: "alpha", file: "leak.txt" });
    expect(leak.isError).toBe(true);
    expect(leak.text).not.toContain("TOP_SECRET");
    expect(leak.text).toContain("不在这个 Skill 的目录里");
    const disabled = await context.call("s-acp", "skill_read", { name: "beta" });
    expect(disabled).toMatchObject({ isError: true });
    expect(disabled.text).toContain("没有叫「beta」的 Skill");
    expect((await context.call("s-acp", "skill_read", { name: "alpha", file: "missing.md" })).text).toContain("没有「missing.md」");
    expect((await context.call("s-acp", "skill_read", {})).isError).toBe(true);
    const room = await context.call("s-room", "skill_read", { name: "alpha" });
    expect(room).toMatchObject({ isError: true });
    expect(room.text).not.toContain("ALPHA_BODY");
  });

  it("长文件分段读：提示下一段的 offset；二进制文件不当文字读", async () => {
    const context = toolsSetup();
    writeFileSync(join(context.skillsRoot, "alpha", "long.md"), "x".repeat(9_000) + "END_MARKER");
    const first = await context.call("s-acp", "skill_read", { name: "alpha", file: "long.md" });
    expect(first.text).not.toContain("END_MARKER");
    expect(first.text).toContain("offset=8000");
    const second = await context.call("s-acp", "skill_read", { name: "alpha", file: "long.md", offset: 8000 });
    expect(second.text).toContain("END_MARKER");
    expect((await context.call("s-acp", "skill_read", { name: "alpha", file: "long.md", offset: 99_999 })).isError).toBe(true);
    writeFileSync(join(context.skillsRoot, "alpha", "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    expect((await context.call("s-acp", "skill_read", { name: "alpha", file: "logo.png" })).text).toContain("二进制文件");
  });
});
