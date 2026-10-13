import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  RuntimeEventDraft,
  StartThreadInput,
  StartThreadResult,
  StartTurnInput,
  StartTurnResult,
} from "@suduo/client-contracts";
import { CapabilityStore } from "../src/application/capabilities/capability-store.js";
import { CapabilityToolRegistry } from "../src/application/capabilities/capability-tools.js";
import { sessionCapabilitiesProvider, sessionMcpCapabilities } from "../src/application/capabilities/session-capabilities.js";
import { SkillMountService } from "../src/application/capabilities/skill-mount.js";
import type { UpstreamTool } from "../src/application/capabilities/upstream-mcp-pool.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { SessionService } from "../src/application/session-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { CapabilityRepository } from "../src/infrastructure/db/repositories/capability-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { ToolTokenRegistry } from "../src/infrastructure/mcp/tool-tokens.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";

/** 能力层 C1-5a：会话详情里的「我的 MCP」（需求 4.4、R7）。 */

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const SECRET = "sk-session-capabilities-7f3a9d2b";

class RecordingRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  readonly agentId = "codex";
  readonly supportsToolServer = true;
  readonly inputs: StartThreadInput[] = [];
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

/** 与 server-application 同一套装配：真实能力库 + 工具表（假上游）+ 监督器签令牌 + 会话详情。 */
function stack(options: { tools?: UpstreamTool[] } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "suduo-session-capabilities-")));
  dirs.push(dir);
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  cleanups.push(() => database.close());
  const projects = new ProjectRepository(database);
  const shop = projects.create({ id: "p-shop", name: "shop", rootPath: join(dir, "shop"), rootPathKey: join(dir, "shop"), now: 1 });
  projects.create({ id: "p-admin", name: "admin", rootPath: join(dir, "admin"), rootPathKey: join(dir, "admin"), now: 1 });
  const rootDir = join(dir, "capabilities");
  const store = new CapabilityStore({
    repository: new CapabilityRepository(database),
    secrets: new LocalSecretStore(join(dir, "secrets", "access.json"), Date.now, () => undefined),
    projectExists: (id) => projects.getById(id) !== null,
    rootDir,
  });
  const listed = options.tools ?? [
    { name: "lookup", annotations: { readOnlyHint: true } },
    { name: "search", annotations: { readOnlyHint: true } },
    { name: "create_item" },
  ];
  const pool = {
    listTools: vi.fn(async () => ({ server: null, tools: listed })),
    callTool: async () => ({ content: [] }),
  };
  const capabilityTools = new CapabilityToolRegistry({ store, pool, log: () => undefined });
  const tokens = new ToolTokenRegistry();
  const runtime = new RecordingRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  // 同 server-application：房间会话不挂（R7），其余 = 本项目启用的（R9）。
  const supervisor = new RuntimeSupervisor(registry, {}, {
    tokens,
    url: () => "http://127.0.0.1:1/mcp",
    capabilities: (session) => (session.kind === "room_task" ? [] : capabilityTools.forProject(session.projectId)),
  });
  const skills = new SkillMountService({ capabilities: () => store.list(), skillsRoot: join(rootDir, "skills"), log: () => undefined });
  supervisor.setSkillMounts(skills);
  const sessions = new SessionRepository(database);
  const service = new SessionService(database, projects, sessions, new SessionThreadRepository(database), supervisor);
  service.setCapabilities(sessionCapabilitiesProvider({ skills, mounted: (sessionId) => supervisor.mountedMcpFor(sessionId), tools: capabilityTools, store }));
  const setup = { developerInstructions: "需求卡", dynamicTools: [{ name: "suduo_requirement_get", description: "读需求", inputSchema: { type: "object" } }] };
  const addMcp = (name: string) =>
    store.createMcp({
      name,
      config: { transport: "stdio", command: "node", args: ["server.mjs"], env: [{ name: "API_TOKEN", secret: true, value: SECRET }, { name: "REGION", value: "eu" }] },
    });
  return { store, capabilityTools, pool, tokens, supervisor, runtime, service, shop, setup, addMcp };
}

describe("会话详情里的我的 MCP（C1-5a）", () => {
  it("普通会话：列出本会话实际挂上的我的 MCP（名称、短名）；工具数先取测试统计，列过上游后用列出的；不含任何凭据", async () => {
    const s = stack();
    const jira = s.addMcp("Jira Cloud");
    const db = s.addMcp("db readonly");
    const created = await s.service.create(s.shop.id, { title: "t", agentId: "codex" }, s.setup, { locale: "zh-CN" });
    expect(s.tokens.grantFor(created.id)?.capabilityIds).toEqual(expect.arrayContaining([jira.id, db.id]));

    // 没测过、也还没列过：工具数未知
    expect(s.service.get(created.id).capabilities).toMatchObject({
      mcp: [
        { capabilityId: db.id, name: "db readonly", shortName: db.shortName, toolCount: null, readCount: null, writeCount: null },
        { capabilityId: jira.id, name: "Jira Cloud", shortName: jira.shortName, toolCount: null, readCount: null, writeCount: null },
      ],
      mcpNote: null,
      mcpPending: false,
    });

    // 测试记下的统计
    s.store.recordToolStats(jira.id, { total: 8, read: 6, write: 2, testedAt: 10 });
    expect(s.service.get(created.id).capabilities?.mcp.find((item) => item.capabilityId === jira.id)).toMatchObject({ toolCount: 8, readCount: 6, writeCount: 2 });

    // Agent 连上来列过工具：用这次列出的（2 读 1 写）
    await s.capabilityTools.list([jira.id, db.id]);
    const detail = s.service.get(created.id);
    expect(detail.capabilities?.mcp.map((item) => [item.name, item.toolCount, item.readCount, item.writeCount])).toEqual([
      ["db readonly", 3, 2, 1],
      ["Jira Cloud", 3, 2, 1],
    ]);
    // 只有名称、短名与统计：密钥、命令、环境变量都不在会话详情里
    const json = JSON.stringify(detail);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("API_TOKEN");
    expect(json).not.toContain("server.mjs");
    expect(Object.keys(detail.capabilities!.mcp[0]!).sort()).toEqual(["capabilityId", "name", "readCount", "shortName", "toolCount", "writeCount"]);

    // 改了连接方式：列过的作废、测试统计清掉 → 回到未知
    s.store.updateMcp(jira.id, { config: { transport: "http", url: "https://jira.example.test/mcp" } });
    expect(s.service.get(created.id).capabilities?.mcp.find((item) => item.capabilityId === jira.id)).toMatchObject({ toolCount: null });
  });

  it("房间会话不挂我的 MCP（R7）：mcp 为空、mcpNote = room", async () => {
    const s = stack();
    s.addMcp("Jira Cloud");
    const created = await s.service.create(s.shop.id, { title: "t", agentId: "codex" }, s.setup, { kind: "room_task", locale: "zh-CN" });
    expect(s.tokens.grantFor(created.id)?.capabilityIds).toBeUndefined();
    expect(s.service.get(created.id).capabilities).toMatchObject({ mcp: [], mcpNote: "room", skills: [], skillsNote: "room" });
  });

  it("没有我的 MCP、或在这个项目里关掉了：mcp 为空、mcpNote 为 null", async () => {
    const s = stack();
    const none = await s.service.create(s.shop.id, { title: "t", agentId: "codex" }, s.setup, { locale: "zh-CN" });
    expect(s.service.get(none.id).capabilities).toEqual({ skills: [], skillsNote: null, mcp: [], mcpNote: null, mcpPending: false });
    const jira = s.addMcp("Jira Cloud");
    s.store.setProjects(jira.id, { overrides: [{ projectId: "p-shop", enabled: false }] });
    const off = await s.service.create(s.shop.id, { title: "t2", agentId: "codex" }, s.setup, { locale: "zh-CN" });
    expect(s.service.get(off.id).capabilities?.mcp).toEqual([]);
  });

  it("按实际挂上的：之后在项目里关掉的，续接前仍列着；这次运行里还没接上过时按现在的项目启用算并标 mcpPending", async () => {
    const s = stack();
    const jira = s.addMcp("Jira Cloud");
    const created = await s.service.create(s.shop.id, { title: "t", agentId: "codex" }, s.setup, { locale: "zh-CN" });
    s.store.setProjects(jira.id, { overrides: [{ projectId: "p-shop", enabled: false }] });
    expect(s.service.get(created.id).capabilities).toMatchObject({ mcp: [{ name: "Jira Cloud" }], mcpPending: false });
    // 像本机服务重启后、还没续接时：监督器没记录，按现在的设置（已关掉）
    const restarted = (projectId: string, enabled: readonly string[]) =>
      sessionMcpCapabilities({ id: created.id, projectId }, { mountedIds: () => null, forProject: () => enabled, get: (id) => s.store.get(id), listedStats: () => null });
    expect(restarted("p-shop", [])).toEqual({ mcp: [], mcpNote: null, mcpPending: false });
    // 打开着的：列出来，但标明是「下次开回合时会挂的」
    expect(restarted("p-shop", [jira.id])).toMatchObject({ mcp: [{ name: "Jira Cloud" }], mcpPending: true });
  });

  it("建线程时什么都没挂（没有 SuDuo 工具、也没有我的 MCP），之后添加的 MCP 不当成已挂（复核：令牌只在有工具时才签）", async () => {
    const s = stack();
    const bare = await s.service.create(s.shop.id, { title: "t", agentId: "codex" }, { developerInstructions: "需求卡" }, { locale: "zh-CN" });
    expect(s.tokens.grantFor(bare.id)).toBeNull();
    expect(s.supervisor.mountedMcpFor(bare.id)).toEqual([]);
    s.addMcp("Jira Cloud");
    expect(s.service.get(bare.id).capabilities).toMatchObject({ mcp: [], mcpPending: false });
  });

  it("令牌签过之后删掉的能力不再列出；读能力库出错不拦会话详情", async () => {
    const s = stack();
    const jira = s.addMcp("Jira Cloud");
    s.addMcp("db readonly");
    const created = await s.service.create(s.shop.id, { title: "t", agentId: "codex" }, s.setup, { locale: "zh-CN" });
    await s.store.remove(jira.id, "mcp");
    expect(s.service.get(created.id).capabilities?.mcp.map((item) => item.name)).toEqual(["db readonly"]);

    const lines: Record<string, unknown>[] = [];
    const broken = sessionMcpCapabilities(
      { id: "s-x", projectId: "p-shop" },
      {
        mountedIds: () => null,
        forProject: () => {
          throw new Error("database is locked");
        },
        get: () => null,
        listedStats: () => null,
        log: (line) => lines.push(line),
      },
    );
    expect(broken).toEqual({ mcp: [], mcpNote: null, mcpPending: false });
    expect(lines[0]).toMatchObject({ event: "session.capabilities_failed", sessionId: "s-x" });

    // 只有「找不到」算已删除；读库失败不悄悄少一项，而是整节为空并记日志。
    const unreadable = sessionMcpCapabilities(
      { id: "s-y", projectId: "p-shop" },
      {
        mountedIds: () => ["cap-1"],
        forProject: () => [],
        get: () => {
          throw new Error("disk I/O error");
        },
        listedStats: () => null,
        log: (line) => lines.push(line),
      },
    );
    expect(unreadable).toEqual({ mcp: [], mcpNote: null, mcpPending: false });
    expect(lines[1]).toMatchObject({ event: "session.capabilities_failed", sessionId: "s-y", message: "disk I/O error" });
  });

  it("工具表的列出统计只认配置没变的（listedStats）", async () => {
    const s = stack({ tools: [{ name: "only_read", annotations: { readOnlyHint: true } }] });
    const jira = s.addMcp("Jira Cloud");
    expect(s.capabilityTools.listedStats(jira.id)).toBeNull();
    await s.capabilityTools.list([jira.id]);
    expect(s.capabilityTools.listedStats(jira.id)).toEqual({ total: 1, read: 1, write: 0 });
    s.store.updateMcp(jira.id, { name: "Jira" });
    expect(s.capabilityTools.listedStats(jira.id)).toBeNull();
    expect(s.capabilityTools.listedStats("missing")).toBeNull();
  });
});
