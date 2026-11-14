import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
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
import { sessionCapabilitiesProvider } from "../src/application/capabilities/session-capabilities.js";
import { SkillMountService, withSkillCatalog, withSkillToolNames, withSkillTools } from "../src/application/capabilities/skill-mount.js";
import { isBuiltinSkillName } from "../src/application/playbook/builtin-skills.js";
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
import type { McpToolCallResult, McpToolHost } from "../src/infrastructure/mcp/mcp-endpoint.js";
import { ToolTokenRegistry, type ToolGrant } from "../src/infrastructure/mcp/tool-tokens.js";
import { staticToolVerdict } from "../src/infrastructure/mcp/tool-gate.js";
import { ToolConsentService } from "../src/application/session-tools/tool-consent.js";
import { claudeWriteProtectRules } from "../src/infrastructure/runtime/claude/claude-permissions.js";
import { skillReadAllowed, skillReadRoots } from "../src/infrastructure/runtime/claude/claude-skill-access.js";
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
  // 与本机服务同一套装配：Skills + 我的 MCP（这里的监督器不挂我的 MCP，令牌里没有能力 → mcp 为空）。
  service.setCapabilities(sessionCapabilitiesProvider({ skills: lib.mounts, mounted: (sessionId) => supervisor.mountedMcpFor(sessionId), tools: { forProject: () => [], listedStats: () => null }, store: lib.store }));
  const setup = { developerInstructions: "需求卡", dynamicTools: [{ name: "suduo_requirement_get", description: "读需求", inputSchema: { type: "object" } }] };
  return { ...lib, sessions, threads, codex, acp, supervisor, service, setup, tokens };
}

describe("内置的流程 Skill（工作方式「文档驱动」，K3）", () => {
  const builtin = (skills: readonly RuntimeManagedSkill[] | undefined) => names(skills).filter((name) => name.startsWith("suduo-playbook-"));

  it("没有会话按「文档驱动」开过：什么都不写，清单和以前一样", () => {
    const lib = library();
    lib.mounts.setPlaybookOf(() => "light");
    const assembly = lib.mounts.assemble(session());
    expect(names(assembly?.enabled)).toEqual(["alpha", "gamma"]);
    expect(names(assembly?.mount?.disabled)).toEqual(["beta"]);
    expect(existsSync(join(lib.skillsRoot, "suduo-playbook-requirement-zh"))).toBe(false);
  });

  it("会话按「文档驱动」开的：挂上四个内置 Skill（按会话语言挑一份），另一种语言的那四个按没启用关掉", () => {
    const lib = library();
    const playbooks = new Map([["s-docs", "docs"], ["s-en", "docs"]]);
    lib.mounts.setPlaybookOf((sessionId) => playbooks.get(sessionId) ?? "light");

    const zh = lib.mounts.assemble(session({ id: "s-docs" }));
    expect(builtin(zh?.enabled)).toEqual(["suduo-playbook-decision-zh", "suduo-playbook-design-zh", "suduo-playbook-requirement-zh", "suduo-playbook-wrap-up-zh"]);
    expect(builtin(zh?.mount?.disabled)).toEqual(["suduo-playbook-decision-en", "suduo-playbook-design-en", "suduo-playbook-requirement-en", "suduo-playbook-wrap-up-en"]);
    // 装的 Skill 照旧。
    expect(names(zh?.enabled).filter((name) => !name.startsWith("suduo-playbook-"))).toEqual(["alpha", "gamma"]);

    const en = lib.mounts.assemble(session({ id: "s-en", locale: "en" }));
    expect(builtin(en?.enabled)).toEqual(["suduo-playbook-decision-en", "suduo-playbook-design-en", "suduo-playbook-requirement-en", "suduo-playbook-wrap-up-en"]);

    // 正文写在能力库的 Skill 根目录下：有头部（名字与说明）、有做法、文档模板附在后面（四个反引号围着，模板里的代码块关不上它）。
    const requirement = readFileSync(join(lib.skillsRoot, "suduo-playbook-requirement-zh", "SKILL.md"), "utf8");
    expect(requirement.startsWith("---\nname: suduo-playbook-requirement-zh\ndescription: ")).toBe(true);
    expect(requirement).toContain("「原话」一节把用户的原话照录");
    expect(requirement).toContain("````markdown\n---\n");
    expect(requirement).toContain("doc_type: requirement");
    expect(requirement.trimEnd().endsWith("````")).toBe(true);
    const wrapUp = readFileSync(join(lib.skillsRoot, "suduo-playbook-wrap-up-en", "SKILL.md"), "utf8");
    expect(wrapUp).toContain("Don't commit or push yourself.");
    expect(wrapUp).not.toMatch(/[\u4e00-\u9fff]/u);
    expect(wrapUp).not.toContain("````");
  });

  it("写出来之后它们就在根目录里：轻量的会话、讨论里的任务要把八个都关掉，一个都不启用", () => {
    const lib = library();
    const playbooks = new Map([["s-docs", "docs"], ["s-room", "docs"]]);
    lib.mounts.setPlaybookOf((sessionId) => playbooks.get(sessionId) ?? null);
    lib.mounts.assemble(session({ id: "s-docs" }));

    const light = lib.mounts.assemble(session({ id: "s-light" }));
    expect(builtin(light?.enabled)).toEqual([]);
    expect(builtin(light?.mount?.disabled)).toHaveLength(8);
    const room = lib.mounts.assemble(session({ id: "s-room", kind: "room_task" }));
    expect(room?.enabled).toEqual([]);
    expect(builtin(room?.mount?.disabled)).toHaveLength(8);
  });

  it("八个内置 Skill 的头部都是合法的 YAML，名字与说明读得出来（英文说明里有「冒号 + 空格」，第四轮复核 中 3）", () => {
    const lib = library();
    lib.mounts.setPlaybookOf(() => "docs");
    lib.mounts.assemble(session());
    const found = readdirSync(lib.skillsRoot).filter((name) => name.startsWith("suduo-playbook-")).sort();
    expect(found).toHaveLength(8);
    for (const name of found) {
      const text = readFileSync(join(lib.skillsRoot, name, "SKILL.md"), "utf8");
      const head = parseYaml(text.slice(4, text.indexOf("\n---\n", 4))) as { name: unknown; description: unknown };
      expect(head.name, name).toBe(name);
      expect(typeof head.description, name).toBe("string");
      expect(String(head.description).length, name).toBeGreaterThan(10);
      expect(isBuiltinSkillName(name)).toBe(true);
    }
    const english = readFileSync(join(lib.skillsRoot, "suduo-playbook-requirement-en", "SKILL.md"), "utf8");
    expect((parseYaml(english.slice(4, english.indexOf("\n---\n", 4))) as { description: string }).description).toContain(": ");
    expect(isBuiltinSkillName("suduo-playbook-notes")).toBe(false);
  });

  it("保留的目录名已经被用户早先装的 Skill 占着：不覆盖它的文件、不把它当内置的再列一遍，其余的照挂（第四轮复核）", () => {
    const lib = library();
    const dir = writeSkill(lib.skillsRoot, "suduo-playbook-requirement-zh");
    const mine = lib.store.addSkill({
      name: "suduo-playbook-requirement-zh",
      skillName: "suduo-playbook-requirement-zh",
      description: "我自己写的",
      preview: "",
      installDir: dir,
      source: { type: "folder" as const, location: "/src", ref: null, subdir: null },
    });
    const before = readFileSync(join(dir, "SKILL.md"), "utf8");
    lib.mounts.setPlaybookOf(() => "docs");
    const assembly = lib.mounts.assemble(session());
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(before);
    const same = [...(assembly?.enabled ?? []), ...(assembly?.mount?.disabled ?? [])].filter((skill) => skill.name === "suduo-playbook-requirement-zh");
    expect(same.map((skill) => skill.id)).toEqual([mine.id]);
    // 另外三个中文的内置 Skill 照挂。
    expect((assembly?.enabled ?? []).filter((skill) => skill.id.startsWith("builtin:")).map((skill) => skill.name)).toEqual(["suduo-playbook-decision-zh", "suduo-playbook-design-zh", "suduo-playbook-wrap-up-zh"]);
    expect(lib.logs.filter((line) => line["event"] === "skills.builtin_name_taken")).toEqual([{ event: "skills.builtin_name_taken", name: "suduo-playbook-requirement-zh" }]);
    // 再挂一次不重复记日志。
    lib.mounts.assemble(session());
    expect(lib.logs.filter((line) => line["event"] === "skills.builtin_name_taken")).toHaveLength(1);
  });

  it("内置的目录靠 SuDuo 自己写的标记认，不靠名字：不带标记的同名目录（哪怕不在能力库里、哪怕只差大小写）一个字节都不动（第五轮复核 低 2，红线）", () => {
    const lib = library();
    // 一个不在能力库里的同名目录（比如条目删了、目录没删掉），和一个只差大小写的目录（大小写不敏感的文件系统上它和保留名是同一个目录）。
    const orphan = writeSkill(lib.skillsRoot, "suduo-playbook-design-zh");
    const upper = writeSkill(lib.skillsRoot, "SUDUO-PLAYBOOK-DECISION-ZH");
    const before = [orphan, upper].map((dir) => readFileSync(join(dir, "SKILL.md"), "utf8"));
    lib.mounts.setPlaybookOf(() => "docs");
    const assembly = lib.mounts.assemble(session());
    expect([orphan, upper].map((dir) => readFileSync(join(dir, "SKILL.md"), "utf8"))).toEqual(before);
    expect(existsSync(join(orphan, ".suduo-builtin"))).toBe(false);
    const enabled = (assembly?.enabled ?? []).filter((skill) => skill.id.startsWith("builtin:")).map((skill) => skill.name);
    expect(enabled).not.toContain("suduo-playbook-design-zh");
    expect(enabled).toContain("suduo-playbook-requirement-zh");
    expect(enabled).toContain("suduo-playbook-wrap-up-zh");
    // 自己写的带标记；空目录（上一次建到一半）接着用。
    expect(existsSync(join(lib.skillsRoot, "suduo-playbook-requirement-zh", ".suduo-builtin"))).toBe(true);
    const fresh = library();
    mkdirSync(join(fresh.skillsRoot, "suduo-playbook-wrap-up-en"), { recursive: true });
    fresh.mounts.setPlaybookOf(() => "docs");
    fresh.mounts.assemble(session({ locale: "en" }));
    expect(readFileSync(join(fresh.skillsRoot, "suduo-playbook-wrap-up-en", "SKILL.md"), "utf8")).toContain("Don't commit or push yourself.");
  });

  it("重建线程时按这一次开场的档位挂（还没写进会话）：给了就按给的，没给按会话上记下的（第五轮复核）", () => {
    const lib = library();
    lib.mounts.setPlaybookOf(() => "light");
    expect(builtin(lib.mounts.assemble(session(), "docs")?.enabled)).toHaveLength(4);
    expect(builtin(lib.mounts.assemble(session())?.enabled)).toEqual([]);
    lib.mounts.setPlaybookOf(() => "docs");
    expect(builtin(lib.mounts.assemble(session(), "light")?.enabled)).toEqual([]);
    expect(builtin(lib.mounts.assemble(session(), null)?.enabled)).toEqual([]);
    expect(builtin(lib.mounts.assemble(session())?.enabled)).toHaveLength(4);
  });

  it("内置 Skill 的文件被改过、或这一版内容变了：下次要用时按这一版写回去；读不到会话的档位不拦开会话", () => {
    const lib = library();
    lib.mounts.setPlaybookOf(() => "docs");
    lib.mounts.assemble(session());
    const file = join(lib.skillsRoot, "suduo-playbook-design-zh", "SKILL.md");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, "被人改过的内容\n");
    lib.mounts.assemble(session());
    expect(readFileSync(file, "utf8")).toBe(original);

    lib.mounts.setPlaybookOf(() => {
      throw new Error("db closed");
    });
    const assembly = lib.mounts.assemble(session());
    expect(builtin(assembly?.enabled)).toEqual([]);
    expect(names(assembly?.enabled).filter((name) => !name.startsWith("suduo-playbook-"))).toEqual(["alpha", "gamma"]);
    expect(lib.logs.some((line) => line["event"] === "skills.builtin_failed")).toBe(true);
  });
});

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
      mcp: [],
      mcpNote: null,
      mcpPending: false,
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
    expect(stack.service.get(created.id).capabilities).toEqual({ skills: [], skillsNote: "room", mcp: [], mcpNote: "room", mcpPending: false });
  });
});

/** 只够 Codex 运行时挂 Skill 用的假连接。 */
class FakeCodexConnection implements RpcConnection {
  readonly transportKind = "stdio" as const;
  readonly requests: Array<{ method: string; params: JsonValue | undefined }> = [];
  skills: JsonValue[] = [];
  failExtraRoots = false;
  /** 续接报错（还没跑过回合的线程 Codex 没有会话记录）。 */
  failResume = false;
  /** 开回合回包里的状态：inProgress = 回合还在跑（线程记成忙）。 */
  turnStatus = "completed";
  /** thread/start 等它放行才回（建线程途中能力库变了的测试用）。 */
  threadStartGate: Promise<void> | null = null;
  /** extraRoots/set 等它放行才回（并发登记的测试用）。 */
  extraRootsGate: Promise<void> | null = null;
  readonly order: string[] = [];
  private threadSeq = 0;
  constructor(readonly connectionId = "fake-connection") {}
  async request(method: string, params: JsonValue | undefined, options: RpcRequestOptions): Promise<JsonValue> {
    void options;
    this.requests.push({ method, params });
    this.order.push(method);
    if (method === "initialize") return { userAgent: "fake" };
    if (method === "thread/start") {
      const id = "thread-" + String(++this.threadSeq);
      if (this.threadStartGate !== null) await this.threadStartGate;
      return { thread: { id }, activePermissionProfile: activeProfileOf(params) };
    }
    if (method === "thread/resume" && this.failResume) throw new Error("no rollout found for thread id x");
    if (method === "thread/resume") return { thread: { id: (params as Record<string, JsonValue>)["threadId"] as string }, activePermissionProfile: activeProfileOf(params) };
    if (method === "turn/start") return { turn: { id: "turn-" + String(this.requests.length), status: this.turnStatus } };
    if (method === "config/read") return { config: {}, origins: {}, layers: [] };
    if (method === "skills/extraRoots/set" && this.extraRootsGate !== null) {
      await this.extraRootsGate;
      this.order.push("skills/extraRoots/set:done");
    }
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

/** 房间任务（ADR-0026）：建线程 / 续接回报的生效权限配置照抄请求里的名字（真 Codex 的行为）。 */
function activeProfileOf(params: JsonValue | undefined): JsonValue {
  const name = (params as Record<string, JsonValue> | undefined)?.["permissions"];
  return typeof name === "string" ? { id: name, extends: null } : null;
}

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

describe("Codex（复核修正）：嵌套 SKILL.md、并发登记、能力库变了重载线程", () => {
  it("关闭项：没启用的 Skill 目录里所有 SKILL.md 都关（跳过点开头的目录），启用的只关嵌套的", async () => {
    const root = tempDir();
    writeSkill(root, "alpha", { "sub/SKILL.md": "---\nname: sub\ndescription: x\n---\n" });
    writeSkill(root, "beta", { "pack/inner/SKILL.md": "---\nname: inner\ndescription: x\n---\n", ".hidden/SKILL.md": "x" });
    const connection = new FakeCodexConnection();
    const runtime = codexRuntime(connection);
    await runtime.startThread(threadInput(mountOf(root, ["alpha"], ["beta"])));
    expect(threadConfigOf(connection, "thread/start")).toEqual({
      skills: {
        config: [
          { path: join(root, "beta", "SKILL.md"), enabled: false },
          { path: join(root, "beta", "pack", "inner", "SKILL.md"), enabled: false },
          { path: join(root, "alpha", "sub", "SKILL.md"), enabled: false },
        ],
      },
    });
  });

  it("首次登记根目录时并发建线程：只登记一次，两个线程都等登记完再建", async () => {
    const root = tempDir();
    writeSkill(root, "alpha");
    const connection = new FakeCodexConnection();
    let open: () => void = () => undefined;
    connection.extraRootsGate = new Promise<void>((resolve) => (open = resolve));
    const runtime = codexRuntime(connection);
    const first = runtime.startThread(threadInput(mountOf(root, ["alpha"], [])));
    const second = runtime.startThread({ ...threadInput(mountOf(root, ["alpha"], [])), sessionId: "s-2" });
    await vi.waitFor(() => expect(connection.order).toContain("skills/extraRoots/set"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connection.of("thread/start")).toHaveLength(0);
    open();
    await Promise.all([first, second]);
    expect(connection.of("skills/extraRoots/set")).toHaveLength(1);
    const done = connection.order.indexOf("skills/extraRoots/set:done");
    expect(connection.order.lastIndexOf("thread/start")).toBeGreaterThan(done);
    expect(connection.order.indexOf("thread/start")).toBeGreaterThan(done);
  });

  it("刷新：挂载变了的线程标为待重载，空闲时开回合前带新清单续接；有回合在跑时不动", async () => {
    const root = tempDir();
    for (const name of ["alpha", "beta"]) writeSkill(root, name);
    const connection = new FakeCodexConnection();
    const runtime = codexRuntime(connection);
    const started = await runtime.startThread(threadInput(mountOf(root, [], ["alpha"])));
    const threadRef = started.primaryThread.threadRef;
    const turnOf = { sessionId: "s-1", threadRef, clientTurnId: "c", input: [{ type: "text" as const, text: "hi" }], projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" as const };
    // 挂载没变：不标
    runtime.refreshSkills(() => mountOf(root, [], ["alpha"]));
    expect(runtime.isThreadLoaded(threadRef)).toBe(true);
    // 回合在跑：标了也不重载
    connection.turnStatus = "inProgress";
    await runtime.startTurn(turnOf);
    runtime.refreshSkills(() => mountOf(root, [], ["alpha", "beta"]));
    expect(runtime.isThreadLoaded(threadRef)).toBe(true);
    await runtime.startTurn(turnOf);
    expect(connection.of("thread/resume")).toHaveLength(0);
    // 空闲后（新连接上的同一线程用一个空闲的运行时模拟）：开回合前续接，清单换上新的
    const idle = new FakeCodexConnection();
    const idleRuntime = codexRuntime(idle);
    const idleStarted = await idleRuntime.startThread(threadInput(mountOf(root, [], ["alpha"])));
    await idleRuntime.startTurn({ ...turnOf, threadRef: idleStarted.primaryThread.threadRef });
    idleRuntime.refreshSkills(() => mountOf(root, [], ["alpha", "beta"]));
    expect(idleRuntime.isThreadLoaded(idleStarted.primaryThread.threadRef)).toBe(false);
    await idleRuntime.startTurn({ ...turnOf, threadRef: idleStarted.primaryThread.threadRef });
    expect(idle.order.indexOf("thread/resume")).toBeLessThan(idle.order.lastIndexOf("turn/start"));
    expect(idle.order.indexOf("thread/resume")).toBeGreaterThan(idle.order.indexOf("turn/start"));
    expect(threadConfigOf(idle, "thread/resume")).toEqual({
      skills: { config: [{ path: join(root, "alpha", "SKILL.md"), enabled: false }, { path: join(root, "beta", "SKILL.md"), enabled: false }] },
    });
    expect(idleRuntime.isThreadLoaded(idleStarted.primaryThread.threadRef)).toBe(true);
    // 读不了能力库（undefined）：保留原来的
    idleRuntime.refreshSkills(() => undefined);
    expect(idleRuntime.isThreadLoaded(idleStarted.primaryThread.threadRef)).toBe(true);
    // 还没跑过回合的线程（Codex 没有会话记录，卸载后续接不上）：开回合前不重载，这一回合照旧开
    const fresh = await idleRuntime.startThread({ ...threadInput(mountOf(root, [], ["alpha"])), sessionId: "s-new" });
    idle.failResume = true;
    idleRuntime.refreshSkills(() => mountOf(root, [], ["beta"]));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(() => warn.mockRestore());
    const resumesBefore = idle.of("thread/resume").length;
    await expect(idleRuntime.startTurn({ ...turnOf, sessionId: "s-new", threadRef: fresh.primaryThread.threadRef })).resolves.toBeDefined();
    expect(idle.of("thread/resume")).toHaveLength(resumesBefore);
    expect(warn.mock.calls.some(([line]) => String(line).includes("codex.skill_reload_skipped"))).toBe(true);
  });

  it("序列②（聚焦复核）：上次续接失败、卸载着的线程也比；开回合时带该挂的清单续接，不用记下的旧清单", async () => {
    const root = tempDir();
    for (const name of ["x", "n"]) writeSkill(root, name);
    const connection = new FakeCodexConnection();
    const runtime = codexRuntime(connection);
    const started = await runtime.startThread(threadInput(mountOf(root, [], ["x"])));
    const threadRef = started.primaryThread.threadRef;
    const turnOf = { sessionId: "s-1", threadRef, clientTurnId: "c", input: [{ type: "text" as const, text: "hi" }], projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" as const };
    await runtime.startTurn(turnOf);
    connection.failResume = true;
    await expect(runtime.startThread(threadInput(mountOf(root, [], ["x"]), "resume"))).rejects.toThrow();
    connection.failResume = false;
    expect(runtime.refreshSkills((sessionId) => (sessionId === "s-1" ? mountOf(root, [], ["x", "n"]) : undefined))).toEqual([threadRef.threadId]);
    await runtime.startTurn(turnOf);
    expect(threadConfigOf(connection, "thread/resume", 1)).toEqual({
      skills: { config: [{ path: join(root, "x", "SKILL.md"), enabled: false }, { path: join(root, "n", "SKILL.md"), enabled: false }] },
    });
  });

  /** 真实能力库 + 监督器 + Codex 运行时（假连接）：复核实测的序列。 */
  function codexStack() {
    const dir = tempDir();
    const database = openBetterSqlite3Database(":memory:");
    runMigrations(database);
    cleanups.push(() => database.close());
    const projects = new ProjectRepository(database);
    const project = projects.create({ id: "p-shop", name: "shop", rootPath: join(dir, "shop"), rootPathKey: join(dir, "shop"), now: 1 });
    const rootDir = join(dir, "capabilities");
    const skillsRoot = join(rootDir, "skills");
    const store = new CapabilityStore({
      repository: new CapabilityRepository(database),
      secrets: new LocalSecretStore(join(dir, "secrets", "access.json"), Date.now, () => undefined),
      projectExists: (id) => projects.getById(id) !== null,
      rootDir,
    });
    const sessions = new SessionRepository(database);
    const threads = new SessionThreadRepository(database);
    const connection = new FakeCodexConnection();
    const runtime = codexRuntime(connection);
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const supervisor = new RuntimeSupervisor(registry, {});
    const mounts = new SkillMountService({ capabilities: () => store.list(), skillsRoot, log: () => undefined });
    supervisor.setSkillMounts(mounts);
    const service = new SessionService(database, projects, sessions, threads, supervisor);
    const source = { type: "folder" as const, location: "/src", ref: null, subdir: null };
    const install = (name: string) => store.addSkill({ name, skillName: name, description: name, preview: "", installDir: writeSkill(skillsRoot, name), source });
    /** 开过口的会话（Codex 有会话记录、会话有消息）。 */
    const spoken = new Set<string>();
    const talk = async (sessionId: string) => {
      const threadRef = threads.getPrimary(sessionId)!.threadRef;
      const room = sessions.getById(sessionId)!.kind === "room_task";
      const approvalMode = room ? ("readonly" as const) : ("ask" as const);
      // 同发消息服务（message-service.ts）：房间任务的回合带 roomTask（ADR-0026）。
      await runtime.startTurn({ sessionId, threadRef, clientTurnId: "c", input: [{ type: "text", text: "hi" }], projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode, ...(room ? { roomTask: true } : {}) });
      spoken.add(sessionId);
    };
    const send = (sessionId: string) =>
      supervisor.ensureReadyOrRebuild({
        session: { ...sessions.getById(sessionId)!, lastMessageSeq: spoken.has(sessionId) ? 1 : null },
        workspace: sharedWorkspace(project, sessionId),
        binding: threads.getPrimary(sessionId)!,
      });
    const resumes = () => connection.of("thread/resume").map((request) => {
      const params = request.params as Record<string, JsonValue>;
      const config = (params["config"] ?? {}) as Record<string, JsonValue>;
      return { threadId: params["threadId"], skills: config["skills"] ?? null };
    });
    const off = (...names: string[]) => ({ config: names.map((name) => ({ path: join(skillsRoot, name, "SKILL.md"), enabled: false })) });
    return { project, store, skillsRoot, service, connection, runtime, supervisor, send, talk, install, resumes, off, mounts, threads };
  }

  it("序列 a：能力库空着时建的房间线程，之后装了 X、别的会话登记了根目录 → 房间线程下一回合前带上关掉 X 的清单续接（R7）", async () => {
    const stack = codexStack();
    const room = await stack.service.create(stack.project.id, { title: "room", agentId: "codex" }, {}, { kind: "room_task", locale: "zh-CN" });
    expect(threadConfigOf(stack.connection, "thread/start", 0)?.["skills"]).toBeUndefined();
    await stack.talk(room.id);
    stack.install("x");
    await stack.service.create(stack.project.id, { title: "normal", agentId: "codex" }, {}, { locale: "zh-CN" });
    expect(stack.connection.of("skills/extraRoots/set").at(-1)?.params).toEqual({ extraRoots: [stack.skillsRoot] });
    await stack.send(room.id);
    expect(stack.resumes()).toEqual([{ threadId: "thread-1", skills: stack.off("x") }]);
  });

  it("序列 b：房间线程带着关闭清单建好，之后装了 Y → 下一回合前带上关掉 X、Y 的清单续接；别的线程各自发消息时才比、没变不重载", async () => {
    const stack = codexStack();
    stack.install("x");
    const room = await stack.service.create(stack.project.id, { title: "room", agentId: "codex" }, {}, { kind: "room_task", locale: "zh-CN" });
    const normal = await stack.service.create(stack.project.id, { title: "normal", agentId: "codex" }, {}, { locale: "zh-CN" });
    await stack.talk(room.id);
    await stack.talk(normal.id);
    stack.install("y");
    await stack.send(room.id);
    expect(stack.resumes()).toEqual([{ threadId: "thread-1", skills: stack.off("x", "y") }]);
    await stack.send(normal.id);
    expect(stack.resumes()).toHaveLength(2);
    expect(stack.resumes()[1]).toEqual({ threadId: "thread-2", skills: null });
    await stack.send(room.id);
    await stack.send(normal.id);
    expect(stack.resumes()).toHaveLength(2);
  });

  it("序列①（聚焦复核）：装 N 时房间线程还在建、别的会话先发了消息 → 房间线程自己发消息时照样比出来、续接", async () => {
    const stack = codexStack();
    stack.install("x");
    const normal = await stack.service.create(stack.project.id, { title: "normal", agentId: "codex" }, {}, { locale: "zh-CN" });
    await stack.talk(normal.id);
    let open: () => void = () => undefined;
    stack.connection.threadStartGate = new Promise<void>((resolve) => (open = resolve));
    const creating = stack.service.create(stack.project.id, { title: "room", agentId: "codex" }, {}, { kind: "room_task", locale: "zh-CN" });
    await vi.waitFor(() => expect(stack.connection.of("thread/start")).toHaveLength(2));
    stack.install("n");
    await stack.send(normal.id);
    open();
    stack.connection.threadStartGate = null;
    const room = await creating;
    expect(threadConfigOf(stack.connection, "thread/start", 1)?.["skills"]).toEqual(stack.off("x"));
    await stack.talk(room.id);
    await stack.send(room.id);
    expect(stack.resumes().at(-1)).toEqual({ threadId: "thread-2", skills: stack.off("n", "x") });
  });

  it("还没开过口的会话（Codex 没有会话记录）：Skill 变了不报待重载（恢复归档等只续接的路径不失败），发消息时直接重建", async () => {
    const stack = codexStack();
    stack.install("x");
    const room = await stack.service.create(stack.project.id, { title: "room", agentId: "codex" }, {}, { kind: "room_task", locale: "zh-CN" });
    stack.install("y");
    const binding = stack.threads.getPrimary(room.id)!;
    expect(stack.supervisor.refreshSkills({ ...room, projectId: stack.project.id, kind: "room_task", agentId: "codex" } as never)).toEqual(["thread-1"]);
    expect(stack.runtime.isThreadLoaded(binding.threadRef)).toBe(true);
    const rebuilt = await stack.send(room.id);
    expect(rebuilt?.primaryThread.threadRef.threadId).toBe("thread-2");
    expect(stack.resumes()).toEqual([]);
    expect(threadConfigOf(stack.connection, "thread/start", 1)?.["skills"]).toEqual(stack.off("x", "y"));
  });

  it("读不了能力库时用上一次读到的兜底：房间线程照样全部关掉", () => {
    const lib = library();
    let broken = false;
    const mounts = new SkillMountService({ capabilities: () => { if (broken) throw new Error("db busy"); return lib.store.list(); }, skillsRoot: lib.skillsRoot, log: () => undefined });
    expect(mounts.assemble(session())).not.toBeNull();
    broken = true;
    const room = mounts.assemble(session({ kind: "room_task" }));
    expect(names(room?.mount?.disabled)).toEqual(["alpha", "beta", "gamma"]);
    expect(names(mounts.assemble(session())?.enabled)).toEqual(["alpha", "gamma"]);
    const never = new SkillMountService({ capabilities: () => { throw new Error("db busy"); }, skillsRoot: lib.skillsRoot, log: () => undefined });
    expect(never.assemble(session({ kind: "room_task" }))).toBeNull();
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

  it("只挂、只放行真实路径在能力库根目录里的 Skill（目录被换成指到库外的链接不挂）", () => {
    const context = pluginsSetup();
    const outside = join(context.dir, "outside");
    writeSkill(outside, "evil");
    symlinkSync(join(outside, "evil"), join(context.skillsRoot, "evil"));
    const plugins = new ClaudeSkillPlugins({ dir: context.pluginsDir, skillsRoot: context.skillsRoot, log: (line) => context.logs.push(line) });
    const evil: RuntimeManagedSkill = { id: "cap-evil", name: "evil", skillName: "evil", description: "", dir: join(context.skillsRoot, "evil") };
    expect(plugins.acquire([evil])).toBeNull();
    const lease = plugins.acquire([context.alpha, evil])!;
    expect(existsSync(join(lease.path, "skills", "evil"))).toBe(false);
    expect(lease.directories).not.toContain(join(context.skillsRoot, "evil"));
    expect(lease.directories.some((dir) => dir.startsWith(outside))).toBe(false);
    expect(context.logs).toContainEqual(expect.objectContaining({ event: "skills.claude_plugin_outside_library", capabilityId: "cap-evil" }));
    lease.release();
    expect(existsSync(join(outside, "evil", "SKILL.md"))).toBe(true);
  });

  it("建不了链接（Windows 无权限）时退回复制并记日志；拿到端口后才清上次留下的集合目录（正在用的不动）", () => {
    const context = pluginsSetup(() => {
      throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
    });
    const lease = context.plugins.acquire([context.alpha])!;
    expect(lstatSync(join(lease.path, "skills", "alpha")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(lease.path, "skills", "alpha", "SKILL.md"), "utf8")).toContain("ALPHA_BODY");
    expect(context.logs).toContainEqual(expect.objectContaining({ event: "skills.claude_plugin_copy_fallback", capabilityId: "cap-alpha" }));
    lease.release();
    // 上次进程留下的（含软链）：新建实例时不清（同一数据目录的另一个实例可能还开着），拿到端口后 cleanupStale 才清，能力库不动
    const stale = join(context.pluginsDir, "stale");
    mkdirSync(join(stale, "skills"), { recursive: true });
    symlinkSync(context.beta.dir, join(stale, "skills", "beta"));
    const fresh = new ClaudeSkillPlugins({ dir: context.pluginsDir, log: () => undefined });
    expect(existsSync(stale)).toBe(true);
    const inUse = fresh.acquire([context.beta])!;
    fresh.cleanupStale();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(context.beta.dir, "SKILL.md"))).toBe(true);
    // 正在用的集合不清
    expect(existsSync(join(inUse.path, "skills", "beta", "SKILL.md"))).toBe(true);
    inUse.release();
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

  it("query 只传 plugins（不放进 additionalDirectories）；续接时集合变了，下个回合重启查询换插件目录；查询关掉时释放", async () => {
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
    expect(first.additionalDirectories).toBeUndefined();
    expect(existsSync(join(pluginPath, "skills", "alpha", "SKILL.md"))).toBe(true);
    // canUseTool：插件目录与启用的 Skill 目录里的只读直接放行、不弹卡；没启用的、改文件的照常来问
    const ask = (tool: string, input: Record<string, unknown>) =>
      first.canUseTool!(tool, input, { signal: new AbortController().signal, suggestions: [], toolUseID: "tu-" + tool } as never);
    await expect(ask("Read", { file_path: join(pluginPath, "skills", "alpha", "reference.md") })).resolves.toMatchObject({ behavior: "allow" });
    await expect(ask("Read", { file_path: join(context.alpha.dir, "reference.md") })).resolves.toMatchObject({ behavior: "allow" });
    await expect(ask("Grep", { pattern: "REF", path: join(pluginPath, "skills") })).resolves.toMatchObject({ behavior: "allow" });
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(0);
    void ask("Read", { file_path: join(context.beta.dir, "SKILL.md") });
    void ask("Edit", { file_path: join(context.alpha.dir, "reference.md"), old_string: "REF", new_string: "X" });
    await vi.waitFor(() => expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(2));
    queries[0]!.emit(success);
    await vi.waitFor(() => expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1));

    // 能力库变了（刷新）：beta 也启用了 → 下个回合重启查询（续接不丢历史），换成新集合的插件目录，旧目录没人用了就删
    runtime.refreshSkills((sessionId) => (sessionId === "s-1" ? { ...mount, enabled: [context.alpha, context.beta], disabled: [] } : undefined));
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

  it("canUseTool 自动放行的范围：只读工具、真实路径落在插件目录或启用的 Skill 目录里", () => {
    const context = pluginsSetup();
    const lease = context.plugins.acquire([context.alpha])!;
    const roots = skillReadRoots(lease.directories);
    const viaPlugin = join(lease.path, "skills", "alpha", "reference.md");
    expect(skillReadAllowed("Read", { file_path: viaPlugin }, undefined, roots)).toBe(true);
    expect(skillReadAllowed("Read", { file_path: viaPlugin }, join(context.alpha.dir, "reference.md"), roots)).toBe(true);
    expect(skillReadAllowed("Read", { file_path: join(lease.path, ".claude-plugin", "plugin.json") }, undefined, roots)).toBe(true);
    expect(skillReadAllowed("Glob", { pattern: "**/*.md", path: join(lease.path, "skills") }, undefined, roots)).toBe(true);
    expect(skillReadAllowed("Grep", { pattern: "REF", path: context.alpha.dir, glob: "*.md" }, undefined, roots)).toBe(true);
    // 不放行：改文件的、没启用的 Skill、.. 出去的、匹配式带 .. 或绝对路径、不存在的、相对路径、软链指到外面的、没有挂 Skill
    expect(skillReadAllowed("Edit", { file_path: viaPlugin }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Bash", { command: "cat " + viaPlugin }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Read", { file_path: join(context.beta.dir, "SKILL.md") }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Read", { file_path: join(lease.path, "skills", "alpha", "..", "..", "..", "..", "skills", "beta", "SKILL.md") }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Glob", { pattern: "../../**", path: context.alpha.dir }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Glob", { pattern: "/etc/*", path: context.alpha.dir }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Grep", { pattern: "x", path: context.alpha.dir, glob: "../**" }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Glob", { pattern: "{..,x}/**", path: context.alpha.dir }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Grep", { pattern: "x", path: context.alpha.dir, glob: "{..,x}/*.md" }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Read", { file_path: join(context.alpha.dir, "missing.md") }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Read", { file_path: "skills/alpha/reference.md" }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Read", { file_path: viaPlugin }, join(context.dir, "elsewhere.md"), roots)).toBe(false);
    writeFileSync(join(context.dir, "secret.txt"), "S");
    symlinkSync(join(context.dir, "secret.txt"), join(context.alpha.dir, "leak.txt"));
    expect(skillReadAllowed("Read", { file_path: join(context.alpha.dir, "leak.txt") }, undefined, roots)).toBe(false);
    expect(skillReadAllowed("Read", { file_path: viaPlugin }, undefined, [])).toBe(false);
    lease.release();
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
      const content = (result as McpToolCallResult).content;
      return { text: content.map((item) => (item.type === "text" ? item.text : "")).join(""), isError: result["isError"] === true };
    };
    return { ...lib, inner, host, grant, call };
  }

  it("工具清单：授予了才列出，标只读；没授予时原样交给会话工具服务", async () => {
    const context = toolsSetup();
    expect(await context.host.listTools(context.grant("s-acp"))).toEqual([
      { name: "requirement_get", description: "读需求", inputSchema: { type: "object" } },
      expect.objectContaining({ name: "skill_list", annotations: { readOnlyHint: true } }),
      expect.objectContaining({ name: "skill_read", annotations: { readOnlyHint: true }, inputSchema: expect.objectContaining({ required: ["name"] }) }),
    ]);
    expect((await context.host.listTools(context.grant("s-acp", ["suduo_requirement_get"]))).map((tool) => tool.name)).toEqual(["requirement_get"]);
    const result = await context.host.callTool(context.grant("s-acp", ["suduo_requirement_get"]), "skill_list", {}, { requestKey: "k", signal: new AbortController().signal });
    expect(result["content"]).toEqual([{ type: "text", text: "inner:skill_list" }]);
    expect((await context.call("s-acp", "requirement_get")).text).toBe("inner:requirement_get");
    expect(context.inner.calls).toEqual(["skill_list", "requirement_get"]);
  });

  it("调用前确认的闸门把两个工具判为 SuDuo 只读：询问档直接放行、只读档也放行、静态判定同样（C1-2 合入后）", () => {
    const grant: ToolGrant = { sessionId: "s-acp", toolNames: ["suduo_requirement_get", "suduo_skill_list", "suduo_skill_read"], toolTimeoutSec: 600 };
    const consent = new ToolConsentService({ grantFor: () => grant, approvals: { listBySession: () => [] } });
    for (const name of ["skill_list", "skill_read"]) {
      expect(consent.preCall("s-acp", name)).toMatchObject({ verdict: "allow", reason: "read" });
      expect(consent.preCall("s-acp", name, { readonly: true })).toMatchObject({ verdict: "allow", reason: "read" });
      expect(staticToolVerdict({ url: "http://127.0.0.1:1/mcp", token: "t", toolTimeoutSec: 600, tools: ["skill_list", "skill_read"] }, name, true)).toMatchObject({ verdict: "allow" });
    }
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

  it("超过 1MB 不读；中间一级是指到外面的软链不读；Skill 目录本身指到能力库外不读", async () => {
    const context = toolsSetup();
    writeFileSync(join(context.skillsRoot, "alpha", "big.md"), "x".repeat(1024 * 1024 + 10));
    expect((await context.call("s-acp", "skill_read", { name: "alpha", file: "big.md" })).text).toContain("超过 1MB");
    const outside = join(context.dir, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "TOP_SECRET");
    symlinkSync(outside, join(context.skillsRoot, "alpha", "linked"));
    const nested = await context.call("s-acp", "skill_read", { name: "alpha", file: "linked/secret.md" });
    expect(nested).toMatchObject({ isError: true });
    expect(nested.text).not.toContain("TOP_SECRET");
    // 能力库里的 Skill 目录本身是指到库外的软链（记录被改过之类）：整个不读
    writeFileSync(join(outside, "SKILL.md"), "---\nname: evil\ndescription: x\n---\nTOP_SECRET\n");
    symlinkSync(outside, join(context.skillsRoot, "evil"));
    const host = withSkillToolHost(context.inner, {
      session: () => session({ id: "s-acp", agentId: "opencode" }),
      enabled: () => [{ id: "cap-evil", name: "evil", skillName: "evil", description: "x", dir: join(context.skillsRoot, "evil") }],
      skillsRoot: context.skillsRoot,
      log: () => undefined,
    });
    const evil = await host.callTool(context.grant("s-acp"), "skill_read", { name: "evil" }, { requestKey: "k", signal: new AbortController().signal });
    expect(evil.isError).toBe(true);
    expect(JSON.stringify(evil.content)).not.toContain("TOP_SECRET");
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
