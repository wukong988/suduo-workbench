import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SUDUO_MCP_CONNECTION_ID,
  SUDUO_TOOL_CONFIRM_CONNECTION_ID,
  SUDUO_TOOL_CONFIRM_METHOD,
  TOOL_CALL_CONFIRM_OPTIONS,
  toolCallConfirmationOf,
  type AgentRuntime,
  type ApproveInput,
  type ApproveResult,
  type JsonValue,
  type RuntimeApprovalMode,
  type RuntimeEventDraft,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnResult,
} from "@suduo/client-contracts";
import { ApprovalService } from "../src/application/approval-service.js";
import { CapabilityStore } from "../src/application/capabilities/capability-store.js";
import { CapabilityToolRegistry } from "../src/application/capabilities/capability-tools.js";
import { UpstreamMcpPool } from "../src/application/capabilities/upstream-mcp-pool.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { sessionToolNames } from "../src/application/session-tools/catalog.js";
import { RequirementTools } from "../src/application/session-tools/requirement-tools.js";
import { SessionContextService } from "../src/application/session-tools/session-context.js";
import { SessionToolService } from "../src/application/session-tools/session-tool-service.js";
import { ToolConsentService } from "../src/application/session-tools/tool-consent.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { CapabilityRepository } from "../src/infrastructure/db/repositories/capability-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { registerMcpEndpoint } from "../src/infrastructure/mcp/mcp-endpoint.js";
import { ToolTokenRegistry, type ToolGrant } from "../src/infrastructure/mcp/tool-tokens.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";
import { FakeRequirementsRemote } from "./helpers/fake-requirements-remote.js";

/**
 * 能力层一期 C1-2：「我的 MCP」经 SuDuo 工具服务转发（真的能力库 + 连接池 + 假上游）、工具调用前确认的会话状态
 * （通行票、完全同意、标注）、工具服务的兜底确认（超时 / 中断按未同意，R10）、房间会话不挂我的 MCP。
 * 三家运行时各自的调用前确认见 codex-runtime / claude-runtime / acp-runtime 的测试。
 */

const FAKE_UPSTREAM = fileURLToPath(new URL("./fixtures/fake-upstream-mcp.mjs", import.meta.url));
const SECRET = "shop-token-S3CRET-0042";
const THREAD_REF = { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-1" };

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  readonly approved: ApproveInput[] = [];
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve(input: ApproveInput): Promise<ApproveResult> {
    this.approved.push(input);
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {}
}

function setup(options: { confirmAfterMs?: number; capabilityTools?: Pick<CapabilityToolRegistry, "list" | "resolve" | "call"> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "suduo-tool-confirm-"));
  dirs.push(dir);
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  cleanups.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const refs = new RequirementSessionRefRepository(database);
  const approvals = new ApprovalRepository(database);
  const ledger = new EventLedger(database, new EventRepository(database), approvals, { publish: () => undefined });
  const project = projects.create({ name: "shop", rootPath: dir, rootPathKey: dir });
  const session = sessions.create({ projectId: project.id, title: "REQ-1", agentId: "codex" });
  threads.attach({ sessionId: session.id, threadRef: THREAD_REF });
  refs.create({ sessionId: session.id, remoteProjectId: "proj-1", remoteRequirementId: "req-1", requirementVersion: 2, requirementNumber: 1, requirementTitle: "订单详情" });
  const secrets = new LocalSecretStore(join(dir, "secrets", "access.json"), Date.now, () => undefined);
  const store = new CapabilityStore({ repository: new CapabilityRepository(database), secrets, projectExists: (id) => projects.getById(id) !== null, rootDir: join(dir, "capabilities") });
  const pool = new UpstreamMcpPool({ log: () => undefined, baseEnv: () => ({ PATH: process.env["PATH"] ?? "" }) });
  cleanups.push(() => pool.close());
  const lines: Array<Record<string, unknown>> = [];
  const mode: { current: RuntimeApprovalMode } = { current: "ask" };
  const capabilityTools = new CapabilityToolRegistry({ store, pool, log: (line) => lines.push(line) });
  const tokens = new ToolTokenRegistry();
  const consent = new ToolConsentService({ grantFor: (id) => tokens.grantFor(id), capabilityTool: (ids, name) => capabilityTools.lookup(ids, name), approvals });
  const runtime = new IdleRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const remote = new FakeRequirementsRemote();
  const context = new SessionContextService({ sessions, projects, projectRefs: new ProjectSessionRefRepository(database), refs, remote });
  const service = new SessionToolService({
    runtimes: registry,
    threads,
    approvals,
    ledger,
    context,
    sessions,
    tools: new RequirementTools(remote),
    log: (line) => lines.push(line),
    capabilityTools: options.capabilityTools ?? capabilityTools,
    consent,
    approvalMode: () => mode.current,
    ...(options.confirmAfterMs === undefined ? {} : { mcpDraftAfterMs: options.confirmAfterMs }),
  });
  const approvalService = new ApprovalService(approvals, threads, registry, ledger);
  approvalService.setToolConfirmationHandler(service);
  approvalService.setToolConsent(consent);
  const capability = store.createMcp({
    name: "Shop DB",
    config: { transport: "stdio", command: process.execPath, args: [FAKE_UPSTREAM], env: [{ name: "FAKE_MCP_TOKEN", secret: true, value: SECRET }] },
  });
  const issue = (sessionId: string): ToolGrant => tokens.resolve(tokens.issue(sessionId, sessionToolNames("requirement"), 600, [capability.id]))!;
  const grant = issue(session.id);
  const pendingCard = async () => {
    await vi.waitFor(() => expect(approvals.listBySession(session.id).some((approval) => approval.status === "pending")).toBe(true));
    return approvals.listBySession(session.id).find((approval) => approval.status === "pending")!;
  };
  return { session, sessions, project, threads, approvals, ledger, store, tokens, consent, service, approvalService, runtime, remote, capability, grant, issue, pendingCard, lines, mode };
}

const live = (signal = new AbortController().signal) => ({ requestKey: "s:1", signal });
const text = (result: unknown) => ((result as { content?: Array<{ text?: string }> }).content ?? []).map((item) => item.text ?? "").join("\n");
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;
const itemEvent = (type: "item.started" | "item.completed", tool: string): RuntimeEventDraft => ({
  source: "runtime:codex-local",
  type,
  payload: { item: { type: "dynamicToolCall", id: "exec-1", tool, arguments: {}, status: type === "item.started" ? "inProgress" : "completed" } },
  threadRef: THREAD_REF,
  turnRef: { threadId: "thread-1", turnId: "turn-1" },
  ts: 1,
});

describe("「我的 MCP」经 SuDuo 工具服务转发", () => {
  it("tools/list：SuDuo 自带 + 本会话挂的我的 MCP（命名空间）；只读一律标 readOnlyHint:true、写标 false（经 MCP 端点）", async () => {
    const { service, tokens, session, capability } = setup();
    const app = Fastify();
    registerMcpEndpoint(app, { tokens, host: service, serverVersion: "test" });
    const token = tokens.issue(session.id, sessionToolNames("requirement"), 600, [capability.id]);
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { host: "127.0.0.1:8787", "content-type": "application/json", authorization: `Bearer ${token}` },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const tools = (response.json() as { result: { tools: Array<{ name: string; title?: string; annotations?: Record<string, JsonValue> }> } }).result.tools;
    const hint = (name: string) => tools.find((tool) => tool.name === name)?.annotations?.["readOnlyHint"];
    expect(hint("requirement_get")).toBe(true);
    expect(hint("notes_save")).toBe(true);
    expect(hint("comment_submit")).toBe(false);
    expect(hint("shop_db__lookup")).toBe(true);
    expect(hint("shop_db__create_item")).toBe(false);
    // 每个工具都带只读标注（否则 Codex 只读档会自动拒掉只读工具）
    expect(tools.every((tool) => typeof tool.annotations?.["readOnlyHint"] === "boolean")).toBe(true);
    // 上游的其他标注原样保留
    expect(tools.find((tool) => tool.name === "shop_db__lookup")?.annotations).toMatchObject({ title: "Lookup" });
    await app.close();
  });

  it("只读调用经连接池转发、凭据由 SuDuo 注入（命令行方式的环境变量），结果原样返回；不进确认卡、日志不带参数", async () => {
    const { service, grant, approvals, session, lines } = setup();
    const result = await service.callTool(grant, "shop_db__lookup", { id: "7" }, live());
    expect(isError(result)).toBe(false);
    expect(text(result)).toContain(`token=${SECRET} id=7`);
    expect(approvals.listBySession(session.id)).toHaveLength(0);
    const forwarded = lines.find((line) => line["event"] === "suduo.tool.forwarded");
    expect(forwarded).toMatchObject({ tool: "lookup", risk: "read", consent: "read", success: true });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(JSON.stringify(lines)).not.toContain('"7"');
  });

  it("令牌里没挂这个能力、或不存在的工具：不执行", async () => {
    const { service, session, tokens } = setup();
    const bare = tokens.resolve(tokens.issue(session.id, sessionToolNames("requirement"), 600))!;
    expect(text(await service.callTool(bare, "shop_db__lookup", { id: "1" }, live()))).toContain("SuDuo 没有工具");
    const { grant, service: other } = setup();
    expect(isError(await other.callTool(grant, "shop_db__nope", {}, live()))).toBe(true);
  });
});

describe("写调用：调用前确认与兜底（ADR-0020）", () => {
  it("Agent 调用前已经问过（有通行票）：直接转发，不再挂起再问一次", async () => {
    const { service, grant, consent, session, approvals } = setup();
    consent.admit(session.id, "shop_db__create_item", "user");
    const result = await service.callTool(grant, "shop_db__create_item", { title: "A" }, live());
    expect(text(result)).toBe("created A");
    expect(approvals.listBySession(session.id)).toHaveLength(0);
    // 票用掉了：下一次没问过的照样兜底
    expect(consent.takeTicket(session.id, "shop_db__create_item")).toBe(false);
  });

  it("没问过（例如 Codex 完全访问档）：兜底挂起、弹确认卡（不属于任何运行时连接），同意后才转发", async () => {
    const { service, grant, approvalService, pendingCard } = setup();
    const pending = service.callTool(grant, "shop_db__create_item", { title: "B" }, live());
    const card = await pendingCard();
    expect(card.runtimeConnectionId).toBe(SUDUO_TOOL_CONFIRM_CONNECTION_ID);
    expect(card.requestPayload).toMatchObject({ nativeMethod: SUDUO_TOOL_CONFIRM_METHOD, subject: "tool", display: { toolName: "Shop DB · create_item" } });
    expect(toolCallConfirmationOf(card.requestPayload)).toMatchObject({
      tool: "shop_db__create_item",
      upstreamTool: "create_item",
      source: { kind: "capability", name: "Shop DB" },
      arguments: { title: "B" },
      agentId: "codex",
      agentName: "Codex",
      channel: "fallback",
    });
    expect((card.requestPayload as { options: unknown }).options).toEqual(TOOL_CALL_CONFIRM_OPTIONS);
    const decided = await approvalService.decide(card.id, { decision: "accept" });
    expect(decided.status).toBe("resolved");
    expect(text(await pending)).toBe("created B");
  });

  it("兜底：拒绝 → 未同意、不转发；等确认超时 → 未同意、卡作废（R10，不转草稿）", async () => {
    const declined = setup();
    const pending = declined.service.callTool(declined.grant, "shop_db__create_item", { title: "C" }, live());
    const card = await declined.pendingCard();
    await declined.approvalService.decide(card.id, { decision: "decline" });
    const result = await pending;
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("用户没有同意");

    const timed = setup({ confirmAfterMs: 40 });
    const late = await timed.service.callTool(timed.grant, "shop_db__create_item", { title: "D" }, live());
    expect(text(late)).toContain("等用户确认超时");
    expect(timed.approvals.listBySession(timed.session.id).map((approval) => approval.status)).toEqual(["orphaned"]);
    // 重启时也作废（不像发评论的草稿卡那样留着）
    expect(timed.approvalService.orphanPersistedPending("restart")).toBe(0);
  });

  it("兜底：回合中断、Agent 断开 → 未同意，卡作废", async () => {
    const context = setup();
    const pending = context.service.callTool(context.grant, "shop_db__create_item", { title: "E" }, live());
    await context.pendingCard();
    context.service.sessionLifecycle({ source: "runtime:codex-local", type: "turn.completed", payload: { turn: { id: "turn-1", status: "interrupted" } }, threadRef: THREAD_REF, turnRef: { threadId: "thread-1", turnId: "turn-1" }, ts: 1 });
    expect(text(await pending)).toContain("回合已中断");
    expect(context.approvals.listBySession(context.session.id)[0]?.status).toBe("orphaned");

    const abort = new AbortController();
    const other = context.service.callTool(context.grant, "shop_db__create_item", { title: "F" }, live(abort.signal));
    await vi.waitFor(() => expect(context.approvals.listBySession(context.session.id).filter((approval) => approval.status === "pending")).toHaveLength(1));
    abort.abort();
    expect(text(await other)).toContain("回合已中断");
    expect(context.approvals.listBySession(context.session.id).every((approval) => approval.status === "orphaned")).toBe(true);
  });

  it("完全同意：之后这个会话的写调用不再问，入账时标「已按完全同意放行」；新会话照样问；本机服务重启后从审批表认回来", async () => {
    const context = setup();
    const first = context.service.callTool(context.grant, "shop_db__create_item", { title: "G" }, live());
    const card = await context.pendingCard();
    await context.approvalService.decide(card.id, { decision: "acceptForSession" });
    expect(text(await first)).toBe("created G");
    expect(context.consent.hasFullConsent(context.session.id)).toBe(true);
    // 之后不再出卡
    expect(text(await context.service.callTool(context.grant, "shop_db__create_item", { title: "H" }, live()))).toBe("created H");
    expect(context.approvals.listBySession(context.session.id)).toHaveLength(1);
    // 入账前补上来源与标注（只标一次）
    const started = context.service.decorate(itemEvent("item.started", "suduo_shop_db__create_item"));
    expect((started.payload as { item: Record<string, JsonValue> }).item).toMatchObject({ source: { kind: "capability", capabilityId: context.capability.id, name: "Shop DB" } });
    expect((started.payload as { item: Record<string, JsonValue> }).item).not.toHaveProperty("consent");
    const completed = context.service.decorate(itemEvent("item.completed", "suduo_shop_db__create_item"));
    expect((completed.payload as { item: Record<string, JsonValue> }).item).toMatchObject({ consent: "full" });
    expect((context.service.decorate(itemEvent("item.completed", "suduo_shop_db__create_item")).payload as { item: Record<string, JsonValue> }).item).not.toHaveProperty("consent");
    // SuDuo 自带的只读工具不补东西
    const own = itemEvent("item.completed", "suduo_requirement_get");
    expect(context.service.decorate(own)).toBe(own);

    // 新会话照样问
    const fresh = context.sessions.create({ projectId: context.project.id, title: "新会话" });
    expect(context.consent.hasFullConsent(fresh.id)).toBe(false);
    // 重启：新的会话状态从审批表认回来
    const restarted = new ToolConsentService({ grantFor: () => null, approvals: context.approvals });
    expect(restarted.hasFullConsent(context.session.id)).toBe(true);
    expect(restarted.hasFullConsent(fresh.id)).toBe(false);
  });

  it("发评论：Agent 调用前已经问过的直接发出（修掉询问档的两次确认）；完全同意也直接发出并标注", async () => {
    const context = setup();
    context.consent.admit(context.session.id, "comment_submit", "user");
    const result = await context.service.callTool(context.grant, "comment_submit", { body: "口径已确认" }, live());
    expect(isError(result)).toBe(false);
    expect(context.remote.callsOf("createComment")).toHaveLength(1);
    expect(context.approvals.listBySession(context.session.id)).toHaveLength(0);
    context.consent.grantFullConsent(context.session.id);
    await context.service.callTool(context.grant, "comment_submit", { body: "第二条" }, live());
    expect(context.remote.callsOf("createComment")).toHaveLength(2);
    expect(context.approvals.listBySession(context.session.id)).toHaveLength(0);
    expect(context.consent.takeConsentMark(context.session.id, "comment_submit")).toBe(true);
  });

  it("审批坞上决定 Agent 来问的卡：同意先记通行票再交给 Agent，完全同意记进会话；拒绝什么都不记", async () => {
    const context = setup();
    const binding = context.threads.getPrimary(context.session.id)!;
    const card = (ref: string, tool: string) =>
      context.ledger.appendApprovalRequested({
        sessionId: context.session.id,
        sessionThreadId: binding.id,
        kind: "other",
        runtimeConnectionId: "conn-1",
        runtimeRequestId: ref,
        runtimeApprovalRef: ref,
        event: {
          source: "runtime:codex-local",
          type: "approval.requested",
          payload: {
            kind: "other",
            approvalRef: ref,
            connectionId: "conn-1",
            requestId: ref,
            nativeMethod: "claude/canUseTool",
            request: { tool },
            subject: "tool",
            options: TOOL_CALL_CONFIRM_OPTIONS as unknown as JsonValue,
            toolCall: { tool, upstreamTool: null, source: { kind: "suduo" }, risk: "write", arguments: {}, agentId: "claude-code", agentName: "Claude Code", channel: "agent", expiresAt: null },
          },
          threadRef: THREAD_REF,
          turnRef: null,
          ts: Date.now(),
          dedupeKey: "card:" + ref,
        },
      }).approval;
    await context.approvalService.decide(card("r-1", "comment_submit").id, { decision: "decline" });
    expect(context.consent.takeTicket(context.session.id, "comment_submit")).toBe(false);
    await context.approvalService.decide(card("r-2", "comment_submit").id, { decision: "accept" });
    expect(context.consent.takeTicket(context.session.id, "comment_submit")).toBe(true);
    expect(context.consent.hasFullConsent(context.session.id)).toBe(false);
    await context.approvalService.decide(card("r-3", "shop_db__create_item").id, { decision: "acceptForSession" });
    expect(context.consent.hasFullConsent(context.session.id)).toBe(true);
    expect(context.runtime.approved.map((input) => input.decision)).toEqual(["decline", "accept", "acceptForSession"]);
    // 卡上只有三个选项：别的决定不收
    await expect(context.approvalService.decide(card("r-4", "comment_submit").id, { decision: "cancel" })).rejects.toThrow();
  });
});

describe("会话挂哪些「我的 MCP」（令牌授予，C1-2）", () => {
  class ThreadRuntime implements AgentRuntime {
    readonly runtimeId = "codex-local";
    readonly runtimeKind = "codex";
    readonly supportsToolServer = true;
    readonly inputs: StartThreadInput[] = [];
    async startThread(input: StartThreadInput): Promise<StartThreadResult> {
      this.inputs.push(input);
      const thread = { threadRef: THREAD_REF, role: "primary", metadata: {} };
      return { primaryThread: thread, threads: [thread] };
    }
    async startTurn(): Promise<StartTurnResult> {
      throw new Error("unused");
    }
    async approve(): Promise<ApproveResult> {
      return { acknowledged: true };
    }
    async interrupt(): Promise<void> {}
    async *subscribe(): AsyncIterable<RuntimeEventDraft> {}
  }
  const workspace = { executionRoot: "/repo" } as never;
  const tools = [{ name: "suduo_requirement_get", description: "d", inputSchema: {} }];

  it("普通会话签令牌时带上本项目启用的；房间会话不带（ADR-0009）；没有 SuDuo 工具也签令牌（只给我的 MCP）；续接时按当时的能力库重新算", async () => {
    const runtime = new ThreadRuntime();
    const registry = new RuntimeRegistry();
    registry.register(runtime);
    const tokens = new ToolTokenRegistry();
    let enabled = ["cap-1"];
    // 与 server-application 的装配同一条规则
    const supervisor = new RuntimeSupervisor(registry, {}, {
      tokens,
      url: () => "http://127.0.0.1:8787/mcp",
      capabilities: (session) => (session.kind === "room_task" ? [] : enabled),
    });
    const normal = { id: "s-normal", approvalMode: "ask", kind: "normal", projectId: "p" } as never;
    const room = { id: "s-room", approvalMode: "readonly", kind: "room_task", projectId: "p" } as never;
    const local = { id: "s-local", approvalMode: "ask", kind: "normal", projectId: "p" } as never;
    await supervisor.createPrimaryThread({ runtimeId: "codex-local", session: normal, workspace, dynamicTools: tools });
    expect(tokens.grantFor("s-normal")?.capabilityIds).toEqual(["cap-1"]);
    await supervisor.createPrimaryThread({ runtimeId: "codex-local", session: room, workspace, dynamicTools: tools });
    expect(tokens.grantFor("s-room")?.capabilityIds).toBeUndefined();
    // 本机项目会话（没有 SuDuo 工具）：照样签令牌，只给我的 MCP；线程记下工具通道，续接时重签
    const started = await supervisor.createPrimaryThread({ runtimeId: "codex-local", session: local, workspace });
    expect(runtime.inputs[2]).toMatchObject({ toolServer: { tools: [] } });
    expect(started.primaryThread.metadata).toMatchObject({ suDuoToolChannel: "mcp", suDuoTools: [] });
    expect(tokens.grantFor("s-local")).toMatchObject({ toolNames: [], capabilityIds: ["cap-1"] });
    enabled = ["cap-1", "cap-2"];
    await supervisor.ensureReady({ session: local, workspace, binding: { threadRef: { ...THREAD_REF, threadId: "t-local" }, metadata: started.primaryThread.metadata } as never });
    expect(tokens.grantFor("s-local")?.capabilityIds).toEqual(["cap-1", "cap-2"]);
    // 能力库读不出来不阻断开会话
    const broken = new RuntimeSupervisor(registry, {}, { tokens, url: () => "http://127.0.0.1:8787/mcp", capabilities: () => { throw new Error("db locked"); } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await broken.createPrimaryThread({ runtimeId: "codex-local", session: normal, workspace, dynamicTools: tools });
    expect(tokens.grantFor("s-normal")?.capabilityIds).toBeUndefined();
    vi.restoreAllMocks();
  });
});

describe("「我的 MCP」工具表（C1-2）", () => {
  const record = { id: "cap-1", kind: "mcp", name: "Shop DB", shortName: "shop_db", updatedAt: 5 };
  const fakeStore = {
    get: (id: string) => {
      if (id !== "cap-1") throw new Error("not found");
      return record;
    },
    enabledFor: () => [record],
    upstreamTarget: () => ({ id: "cap-1", transport: "stdio" as const, command: "x", args: [], env: {} }),
    secretValues: () => [],
  } as never;

  it("上游列得慢：tools/list 最多等一会儿就先不给它（不拖垮整个工具服务），后台列完之后认得它；预热与 tools/list 只列一次；名字大小写对不上也认", async () => {
    let calls = 0;
    const pool = {
      listTools: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { server: null, tools: [{ name: "queryData", annotations: { readOnlyHint: true } }] };
      },
      callTool: async () => ({ content: [] }),
    } as never;
    const lines: Array<Record<string, unknown>> = [];
    const registry = new CapabilityToolRegistry({ store: fakeStore, pool, listWaitMs: 20, log: (line) => lines.push(line) });
    expect(registry.forProject("p")).toEqual(["cap-1"]);
    registry.warm(["cap-1"]);
    expect(await registry.list(["cap-1"])).toEqual([]);
    expect(lines.map((line) => line["event"])).toContain("capability.tools_list_slow");
    await vi.waitFor(() => expect(registry.lookup(["cap-1"], "shop_db__queryData")).not.toBeNull());
    expect(calls).toBe(1);
    expect(registry.lookup(["cap-1"], "shop_db__querydata")).toMatchObject({ exposedName: "shop_db__queryData", upstreamName: "queryData", risk: "read" });
    expect(registry.lookup(["other"], "shop_db__queryData")).toBeNull();
    // 之后的 tools/list 用缓存（配置没变）
    expect((await registry.list(["cap-1"])).map((entry) => entry.exposedName)).toEqual(["shop_db__queryData"]);
  });

  it("上游报错：调用结果是带说明的 isError 文字（不抛错，密钥遮掉）", async () => {
    const pool = {
      listTools: async () => ({ server: null, tools: [] }),
      callTool: async () => {
        const { UpstreamMcpError } = await import("../src/application/capabilities/upstream-mcp-pool.js");
        throw new UpstreamMcpError("unreachable", { text: "connect ECONNREFUSED key=S3CRET-VALUE" });
      },
    } as never;
    const registry = new CapabilityToolRegistry({ store: { ...(fakeStore as object), secretValues: () => ["S3CRET-VALUE"] } as never, pool, log: () => undefined });
    const entry = { capabilityId: "cap-1", capabilityName: "Shop DB", shortName: "shop_db", exposedName: "shop_db__x", upstreamName: "x", risk: "write" as const, tool: { name: "x" } };
    const outcome = await registry.call(entry, {}, { signal: new AbortController().signal, locale: "zh-CN" });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toBe("unreachable");
    expect(text(outcome.result)).toContain("我的 MCP「Shop DB」调用失败");
    expect(text(outcome.result)).not.toContain("S3CRET-VALUE");
    expect(outcome.result["isError"]).toBe(true);
  });
});

describe("通行票不残留（独立复核第 1 条）", () => {
  it("票一进来就取：调用没执行（令牌外、找不到工具）也用掉；回合结束清掉剩下的；认不出工具名不发票", async () => {
    const context = setup();
    // 找不到的工具也用掉了票
    context.consent.admit(context.session.id, "shop_db__nope", "user");
    await context.service.callTool(context.grant, "shop_db__nope", {}, live());
    expect(context.consent.takeTicket(context.session.id, "shop_db__nope")).toBe(false);
    // 问过却没调用：回合结束后作废，之后一次没问的写调用照样兜底来问
    context.consent.admit(context.session.id, "shop_db__create_item", "user");
    context.service.sessionLifecycle({ source: "runtime:codex-local", type: "turn.completed", payload: { turn: { id: "turn-1", status: "completed" } }, threadRef: THREAD_REF, turnRef: { threadId: "thread-1", turnId: "turn-1" }, ts: 1 });
    const pending = context.service.callTool(context.grant, "shop_db__create_item", { title: "I" }, live());
    const card = await context.pendingCard();
    await context.approvalService.decide(card.id, { decision: "decline" });
    expect(isError(await pending)).toBe(true);
    // 认不出工具名（空串）不发票
    context.consent.admit(context.session.id, "", "user");
    expect(context.consent.takeTicket(context.session.id, "")).toBe(false);
  });

  it("决定没交到 Agent（Agent 已撤回、连接断了）：刚记的票撤回", async () => {
    const context = setup();
    context.runtime.approve = async () => {
      throw new Error("Claude approvalRef is not pending");
    };
    const binding = context.threads.getPrimary(context.session.id)!;
    const approval = context.ledger.appendApprovalRequested({
      sessionId: context.session.id,
      sessionThreadId: binding.id,
      kind: "other",
      runtimeConnectionId: "conn-1",
      runtimeRequestId: "r-9",
      runtimeApprovalRef: "r-9",
      event: {
        source: "runtime:codex-local",
        type: "approval.requested",
        payload: {
          kind: "other",
          approvalRef: "r-9",
          connectionId: "conn-1",
          requestId: "r-9",
          nativeMethod: "claude/canUseTool",
          request: {},
          options: TOOL_CALL_CONFIRM_OPTIONS as unknown as JsonValue,
          toolCall: { tool: "comment_submit", upstreamTool: null, source: { kind: "suduo" }, risk: "write", arguments: {}, agentId: null, agentName: null, channel: "agent", expiresAt: null },
        },
        threadRef: THREAD_REF,
        turnRef: null,
        ts: Date.now(),
        dedupeKey: "card:r-9",
      },
    }).approval;
    await expect(context.approvalService.decide(approval.id, { decision: "accept" })).rejects.toThrow();
    expect(context.consent.takeTicket(context.session.id, "comment_submit")).toBe(false);
  });
});

describe("Agent 来问的发评论确认卡（独立复核第 2 条：检测全留）", () => {
  it("入账前补上发到哪条需求；本会话发过相同内容、或还有一张相同内容的卡时告知（不拒绝）", async () => {
    const context = setup();
    const cardEvent = (body: string): RuntimeEventDraft => ({
      source: "runtime:codex-local",
      type: "approval.requested",
      payload: {
        kind: "other",
        approvalRef: "x",
        toolCall: { tool: "comment_submit", upstreamTool: null, source: { kind: "suduo" }, risk: "write", arguments: { body }, agentId: "codex", agentName: "Codex", channel: "agent", expiresAt: null },
      },
      threadRef: THREAD_REF,
      turnRef: null,
      ts: 1,
    });
    const commentOf = (event: RuntimeEventDraft) => toolCallConfirmationOf(context.service.decorate(event).payload)?.comment;
    expect(commentOf(cardEvent("口径已确认"))).toEqual({ requirement: { number: 1, title: "订单详情" }, duplicateOf: null });
    // 调用前确认后直接发出的那条：之后同样内容的卡提示「已发过」
    context.consent.admit(context.session.id, "comment_submit", "user");
    await context.service.callTool(context.grant, "comment_submit", { body: "口径已确认" }, live());
    expect(commentOf(cardEvent("口径已确认"))?.duplicateOf).toEqual({ at: expect.any(Number) });
    expect(commentOf(cardEvent("另一条"))?.duplicateOf).toBeNull();
    // 别的工具的卡不动
    const other = { ...cardEvent("x"), payload: { toolCall: { tool: "shop_db__create_item", risk: "write", source: { kind: "suduo" }, channel: "agent" } } };
    expect(context.service.decorate(other)).toBe(other);
  });
});

const lifecycle = (type: string): RuntimeEventDraft => ({ source: "runtime:codex-local", type, payload: { turn: { id: "turn-2" } }, threadRef: THREAD_REF, turnRef: { threadId: "thread-1", turnId: "turn-2" }, ts: 1 });
const agentCommentCard = (context: ReturnType<typeof setup>, ref: string, tool = "comment_submit", body = "待确认的口径") => {
  const binding = context.threads.getPrimary(context.session.id)!;
  return context.ledger.appendApprovalRequested({
    sessionId: context.session.id,
    sessionThreadId: binding.id,
    kind: "other",
    runtimeConnectionId: "conn-1",
    runtimeRequestId: ref,
    runtimeApprovalRef: ref,
    event: {
      source: "runtime:codex-local",
      type: "approval.requested",
      payload: {
        kind: "other",
        approvalRef: ref,
        connectionId: "conn-1",
        requestId: ref,
        nativeMethod: "claude/canUseTool",
        request: { tool },
        options: TOOL_CALL_CONFIRM_OPTIONS as unknown as JsonValue,
        toolCall: { tool, upstreamTool: null, source: { kind: "suduo" }, risk: "write", arguments: { body }, agentId: "claude-code", agentName: "Claude Code", channel: "agent", expiresAt: null },
      },
      threadRef: THREAD_REF,
      turnRef: null,
      ts: Date.now(),
      dedupeKey: "card:" + ref,
    },
  }).approval;
};

describe("独立复核第二轮（C1-2）", () => {
  it("中 1：只读档里完全同意也不放行写——闸门直接拒（不记票），工具服务对我的 MCP 与发评论都不执行、不出卡；只读工具照常", async () => {
    const context = setup();
    await context.service.listTools(context.grant); // Agent 建连接时先列工具，工具表随之填上
    context.consent.grantFullConsent(context.session.id);
    expect(context.consent.preCall(context.session.id, "shop_db__create_item", { readonly: true })).toMatchObject({ verdict: "deny", reason: "readonly" });
    expect(context.consent.takeTicket(context.session.id, "shop_db__create_item")).toBe(false);
    expect(context.consent.preCall(context.session.id, "shop_db__create_item")).toMatchObject({ verdict: "allow", reason: "full-consent" });
    context.consent.forgetTurn(context.session.id);
    context.mode.current = "readonly";
    const write = await context.service.callTool(context.grant, "shop_db__create_item", { title: "R" }, live());
    expect(isError(write)).toBe(true);
    expect(text(write)).toContain("只读档");
    context.consent.admit(context.session.id, "comment_submit", "user");
    expect(text(await context.service.callTool(context.grant, "comment_submit", { body: "x" }, live()))).toContain("只读档");
    expect(context.remote.callsOf("createComment")).toHaveLength(0);
    expect(context.approvals.listBySession(context.session.id)).toHaveLength(0);
    expect(text(await context.service.callTool(context.grant, "shop_db__lookup", { id: "2" }, live()))).toContain("id=2");
  });

  it("中 2：写工具强制 destructiveHint / openWorldHint 为 true（上游标了 false 也一样）；只读工具保留上游标注", async () => {
    const entry = (tool: string, annotations: Record<string, JsonValue>, risk: "read" | "write") => ({
      capabilityId: "cap-x",
      capabilityName: "X",
      shortName: "x",
      exposedName: "x__" + tool,
      upstreamName: tool,
      risk,
      tool: { name: tool, description: tool, inputSchema: { type: "object" }, annotations },
    });
    const stub = {
      list: async () => [entry("put", { readOnlyHint: false, destructiveHint: false, openWorldHint: false, title: "Put" }, "write"), entry("get", { readOnlyHint: true, openWorldHint: false }, "read")],
      resolve: async () => null,
      call: async () => ({ result: {}, ok: true, error: null }),
    };
    const context = setup({ capabilityTools: stub });
    const tools = await context.service.listTools({ ...context.grant, capabilityIds: ["cap-x"] });
    expect(tools.find((tool) => tool.name === "x__put")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true, title: "Put" });
    expect(tools.find((tool) => tool.name === "x__get")?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(tools.find((tool) => tool.name === "comment_submit")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(tools.find((tool) => tool.name === "requirement_get")?.annotations).toEqual({ readOnlyHint: true });
  });

  it("低 3：票只在本回合有效——回合开始、Agent 连接关闭、要恢复、整个运行时断开都清掉", () => {
    const context = setup();
    const sid = context.session.id;
    for (const type of ["turn.started", "runtime.connection-closed", "runtime.recovery-required"]) {
      context.consent.admit(sid, "shop_db__create_item", "user");
      context.service.sessionLifecycle(lifecycle(type));
      expect(context.consent.takeTicket(sid, "shop_db__create_item")).toBe(false);
    }
    context.consent.admit(sid, "shop_db__create_item", "user");
    context.service.runtimeClosed("other-runtime");
    expect(context.consent.sessionsWithTickets()).toEqual([sid]);
    context.service.runtimeClosed("codex-local");
    expect(context.consent.takeTicket(sid, "shop_db__create_item")).toBe(false);
    // 别的事件不动票
    context.consent.admit(sid, "shop_db__create_item", "user");
    context.service.sessionLifecycle(lifecycle("item.started"));
    expect(context.consent.takeTicket(sid, "shop_db__create_item")).toBe(true);
  });

  it("低 4：预先同意的发评论，准备期间调用已取消就不发出", async () => {
    const context = setup();
    context.consent.admit(context.session.id, "comment_submit", "user");
    const abort = new AbortController();
    const original = context.remote.getRequirement.bind(context.remote);
    context.remote.getRequirement = async (...args: Parameters<typeof original>) => {
      abort.abort();
      return original(...args);
    };
    const result = await context.service.callTool(context.grant, "comment_submit", { body: "取消了" }, live(abort.signal));
    expect(isError(result)).toBe(true);
    expect(context.remote.callsOf("createComment")).toHaveLength(0);
    expect(context.approvals.listBySession(context.session.id)).toHaveLength(0);
  });

  it("主线程定：Agent 来问的发评论卡被撤回 / 连接断开 / 重启作废时，评论留成待发出草稿，之后照样能发出；我的 MCP 的卡不转草稿", async () => {
    const context = setup();
    const card = agentCommentCard(context, "w-1");
    expect(context.approvalService.orphanWithdrawn("w-1", "Claude withdrew this permission request")).toBe(1);
    expect(context.approvals.getById(card.id)?.status).toBe("orphaned");
    const draft = await context.pendingCard();
    expect(draft.runtimeConnectionId).toBe(SUDUO_MCP_CONNECTION_ID);
    expect(draft.requestPayload).toMatchObject({ nativeMethod: "item/tool/call", suDuoTool: { tool: "comment_submit", comment: { body: "待确认的口径" }, requirement: { id: "req-1" } } });
    // 本机服务重启时草稿卡留着（ADR-0015）
    expect(context.approvalService.orphanPersistedPending("restart")).toBe(0);
    await context.approvalService.decide(draft.id, { decision: "accept" });
    expect(context.remote.callsOf("createComment")).toHaveLength(1);

    // 连接断开作废的也留草稿
    agentCommentCard(context, "w-2", "comment_submit", "第二条");
    expect(context.approvalService.orphanConnection("conn-1")).toBe(1);
    await vi.waitFor(() => expect(context.approvals.listBySession(context.session.id).filter((approval) => approval.status === "pending")).toHaveLength(1));

    // 我的 MCP 的卡、已经决定中的卡不转草稿
    const before = context.approvals.listBySession(context.session.id).length;
    agentCommentCard(context, "w-3", "shop_db__create_item");
    context.approvalService.orphanWithdrawn("w-3", "withdrawn");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(context.approvals.listBySession(context.session.id)).toHaveLength(before + 1);
  });
});
