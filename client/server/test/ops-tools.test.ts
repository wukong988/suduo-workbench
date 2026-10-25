import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OPS_CARD_STATEMENT_MAX,
  toolCallConfirmOptions,
  toolCallConfirmationOf,
  type AgentRuntime,
  type ApproveResult,
  type RespondToolCallInput,
  type RuntimeEventDraft,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnResult,
} from "@suduo/client-contracts";
import type { OpsAccountDto, OpsCredentialRequest, OpsCredentialResponse, RecordOpsUsageRequest, FinishOpsUsageRequest } from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { ApprovalService } from "../src/application/approval-service.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { OpsTools, cardStatement, opsCacheSignal } from "../src/application/ops/ops-tools.js";
import { RequirementsV2Service } from "../src/application/requirements-v2-service.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { SessionService } from "../src/application/session-service.js";
import { reviewerDropsTool, sessionToolNames, sessionToolSpecs, suDuoToolRisk, trialDropsTool, delegateChildDropsTool } from "../src/application/session-tools/catalog.js";
import { RequirementTools } from "../src/application/session-tools/requirement-tools.js";
import { SessionContextService } from "../src/application/session-tools/session-context.js";
import { SessionToolService } from "../src/application/session-tools/session-tool-service.js";
import { ToolConsentService } from "../src/application/session-tools/tool-consent.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import type { ApprovalRecord } from "../src/infrastructure/db/repositories/approval-repository.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { WorkspaceMappingRepository } from "../src/infrastructure/db/repositories/workspace-mapping-repository.js";
import { staticToolVerdict } from "../src/infrastructure/mcp/tool-gate.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import type { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { suDuoHookDecision } from "../src/infrastructure/runtime/claude/claude-permissions.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";
import { EvilMysql, FakeMysql, FakeSsh, TlsMysql, testCertificate } from "./helpers/fake-ops-servers.js";
import { OpsExecError, scrubTruncatedTail } from "../src/application/ops/ops-errors.js";

/**
 * 会话里的运维工具（团队运维账号 4.4、4.6、R3–R12；技术设计 K14–K18、K23）：挂在哪些会话、列账号、确认策略在调用前
 * （出卡前的补充）与兜底挂起两条路上的表现、使用记录、报错抹凭据、凭据不落盘。执行器连 mysql2 / ssh2 的假服务。
 */

const PROJECT = "proj-1";
const USER = { id: "11111111-1111-4111-8111-111111111111", loginName: "xiaolin", displayName: "小林" };
const MYSQL_PASSWORD = "Pr0d-Order-Passw0rd#9";
const SSH_PASSWORD = "Deploy-SSH-Secret#42";
const ACCOUNT = {
  roProd: "a0000000-0000-4000-8000-000000000001",
  test: "a0000000-0000-4000-8000-000000000002",
  sshProd: "a0000000-0000-4000-8000-000000000003",
  sshDev: "a0000000-0000-4000-8000-000000000004",
} as const;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

class FakeRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  readonly threadStarts: StartThreadInput[] = [];
  readonly responses: RespondToolCallInput[] = [];
  private ordinal = 0;
  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    this.threadStarts.push(input);
    const thread = { threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: `thread-${String(++this.ordinal)}` }, role: "primary", metadata: {} };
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
  async respondToolCall(input: RespondToolCallInput): Promise<{ delivered: boolean }> {
    this.responses.push(input);
    return { delivered: true };
  }
}

function account(id: string, patch: Partial<OpsAccountDto> & Pick<OpsAccountDto, "kind" | "connection">): OpsAccountDto {
  return {
    id,
    projectId: PROJECT,
    name: id,
    note: "",
    environment: "test",
    readOnly: false,
    secretSet: true,
    secretUnreadable: false,
    secretVersion: 1,
    createdBy: USER as never,
    updatedBy: USER as never,
    createdAt: "2026-10-25T00:00:00.000Z",
    updatedAt: "2026-10-25T00:00:00.000Z",
    ...patch,
  } as OpsAccountDto;
}

async function harness(options: { dataDir?: string; features?: string[]; listFails?: ApiError; executors?: ConstructorParameters<typeof OpsTools>[0]["executors"] } = {}) {
  const mysql = await new FakeMysql({ user: "ro_order", password: MYSQL_PASSWORD }).start();
  cleanups.push(() => mysql.close());
  const ssh = await new FakeSsh({ user: "deploy", password: SSH_PASSWORD }).start();
  cleanups.push(() => ssh.close());
  const mysqlConnection = { host: "127.0.0.1", port: mysql.port, username: "ro_order", database: "order", tls: "off" as const };
  const sshConnection = { host: "127.0.0.1", port: ssh.port, username: "deploy", auth: "password" as const, hostKeyFingerprint: ssh.fingerprint };
  const accounts: OpsAccountDto[] = [
    account(ACCOUNT.roProd, { kind: "mysql", name: "订单库-只读", note: "只读，查订单", environment: "prod", readOnly: true, connection: mysqlConnection }),
    account(ACCOUNT.test, { kind: "mysql", name: "订单库-测试", environment: "test", connection: mysqlConnection }),
    account(ACCOUNT.sshProd, { kind: "ssh", name: "应用服务器-日志", note: "只看日志，别重启服务", environment: "prod", connection: sshConnection }),
    account(ACCOUNT.sshDev, { kind: "ssh", name: "开发机", environment: "dev", connection: sshConnection }),
  ];
  const secrets = new Map<string, OpsCredentialResponse["secret"]>([
    [ACCOUNT.roProd, { password: MYSQL_PASSWORD }],
    [ACCOUNT.test, { password: MYSQL_PASSWORD }],
    [ACCOUNT.sshProd, { password: SSH_PASSWORD }],
    [ACCOUNT.sshDev, { password: SSH_PASSWORD }],
  ]);
  const usage: Array<{ kind: "credential"; accountId: string; input: OpsCredentialRequest; usageId: string } | { kind: "record"; projectId: string; input: RecordOpsUsageRequest } | { kind: "finish"; usageId: string; input: FinishOpsUsageRequest }> = [];
  let usageSeq = 0;
  let credentialFailure: ApiError | null = null;
  const remote = {
    getProject: vi.fn(async (id: string) => ({ id, name: "商城" })),
    getProjectAiRules: vi.fn(async () => ({ version: 0, content: "" })),
    getExternalBoard: vi.fn(async () => ({ board: null })),
    cloudFeatures: vi.fn(async () => options.features ?? ["ops_accounts_v1"]),
    currentUserId: vi.fn(() => USER.id),
    listOpsAccounts: vi.fn(async () => {
      if (options.listFails !== undefined) throw options.listFails;
      return { items: [...accounts] };
    }),
    opsCredential: vi.fn(async (accountId: string, input: OpsCredentialRequest): Promise<OpsCredentialResponse> => {
      if (credentialFailure !== null) throw credentialFailure;
      const found = accounts.find((candidate) => candidate.id === accountId);
      if (found === undefined) throw new ApiError(404, "OPS_NOT_ASSIGNED", (t) => t.remote.errorCodes.OPS_NOT_ASSIGNED);
      const usageId = `00000000-0000-4000-8000-${String(++usageSeq).padStart(12, "0")}`;
      usage.push({ kind: "credential", accountId, input, usageId });
      return { usageId, accountId, kind: found.kind, name: found.name, environment: found.environment, readOnly: found.readOnly, secretVersion: 1, connection: found.connection, secret: secrets.get(accountId) ?? null } as OpsCredentialResponse;
    }),
    recordOpsUsage: vi.fn(async (projectId: string, input: RecordOpsUsageRequest) => {
      usage.push({ kind: "record", projectId, input });
      return {} as never;
    }),
    finishOpsUsage: vi.fn(async (usageId: string, input: FinishOpsUsageRequest) => {
      usage.push({ kind: "finish", usageId, input });
      return {} as never;
    }),
  };

  const root = realpathSync(mkdtempSync(join(options.dataDir ?? tmpdir(), "suduo-ops-tools-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const database = openBetterSqlite3Database(options.dataDir === undefined ? ":memory:" : join(root, "suduo.sqlite"));
  cleanups.push(() => database.close());
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const refs = new RequirementSessionRefRepository(database);
  const projectRefs = new ProjectSessionRefRepository(database);
  const mappings = new WorkspaceMappingRepository(database);
  const ledger = new EventLedger(database, events, approvals, { publish: () => undefined });
  const project = projects.create({ name: "商城", rootPath: root, rootPathKey: root });
  const runtime = new FakeRuntime();
  const toolNamesOf = (sessionId: string) => runtime.threadStarts.find((start) => start.sessionId === sessionId)?.dynamicTools?.map((tool) => tool.name) ?? null;
  const context = new SessionContextService({ sessions, projects, projectRefs, refs, remote: remote as never, toolNamesOf });
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const supervisor = new RuntimeSupervisor(registry);
  const sessionService = new SessionService(database, projects, sessions, threads, supervisor, undefined, undefined, refs, undefined, null, projectRefs);
  const dataDir = join(root, ".v2");
  const settings = new RequirementsSettingsStore(dataDir);
  settings.setBaseUrl("https://requirements.fixture");
  const requirementsV2 = new RequirementsV2Service(settings, new RequirementsCredentialStore(dataDir), remote as unknown as RequirementsRemoteClient, mappings, projects, sessionService, refs, database, context);
  mappings.save({ remoteProjectId: PROJECT, localProjectId: project.id, serverOrigin: "https://requirements.fixture" });
  const grants = new Map<string, string[]>();
  const readonly = new Set<string>();
  const consent = new ToolConsentService({
    grantFor: (sessionId) => (grants.has(sessionId) ? { sessionId, toolNames: grants.get(sessionId)!, toolTimeoutSec: 600 } : null),
    approvals,
  });
  const logs: Array<Record<string, unknown>> = [];
  const makeOps = () =>
    new OpsTools({
      remote,
      approvals,
      consent,
      usageSession: (sessionId) => {
        const session = sessions.getById(sessionId);
        return session === null ? null : { localSessionId: sessionId, title: session.title, agent: session.agentId };
      },
      log: (line) => logs.push(line),
      ...(options.executors === undefined ? {} : { executors: options.executors }),
    });
  let ops = makeOps();
  context.setOps({ mountable: (id) => ops.mountable(id), availableCount: (id) => ops.availableCount(id) });
  const tools = new SessionToolService({
    runtimes: registry,
    threads,
    approvals,
    ledger,
    context,
    sessions,
    tools: new RequirementTools(remote as never),
    consent,
    opsTools: ops,
    approvalMode: (sessionId) => (readonly.has(sessionId) ? "readonly" : null),
    log: (line) => logs.push(line),
    mcpDraftAfterMs: 5_000,
  });
  const approvalService = new ApprovalService(approvals, threads, registry, ledger);
  approvalService.setToolConfirmationHandler(tools);
  approvalService.setToolConsent(consent);
  const text = (result: unknown) => ((result as { content?: Array<{ type: string; text?: string }> }).content ?? []).map((item) => item.text ?? "").join("\n");
  const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;
  const call = (sessionId: string, name: string, args: Record<string, unknown>, signal = new AbortController().signal, toolTimeoutSec = 600) => {
    const toolNames = grants.get(sessionId) ?? toolNamesOf(sessionId) ?? [];
    grants.set(sessionId, toolNames);
    return tools.callTool({ sessionId, toolNames, toolTimeoutSec }, name, args, { requestKey: `${sessionId}:${name}:${String(Math.random())}`, signal });
  };
  const pendingCard = async (sessionId: string) => {
    await vi.waitFor(() => expect(approvals.listBySession(sessionId).some((approval) => approval.status === "pending")).toBe(true));
    return approvals.listBySession(sessionId).find((approval) => approval.status === "pending")!;
  };
  const projectSession = async () => {
    const session = await requirementsV2.createProjectSession(PROJECT, "zh-CN", {});
    grants.set(session.id, toolNamesOf(session.id) ?? []);
    return session;
  };
  const records = () => usage.filter((entry) => entry.kind === "record").map((entry) => (entry as { input: RecordOpsUsageRequest }).input);
  const credentials = () => usage.filter((entry) => entry.kind === "credential") as Array<{ accountId: string; input: OpsCredentialRequest; usageId: string }>;
  const finishes = () => usage.filter((entry) => entry.kind === "finish") as Array<{ usageId: string; input: FinishOpsUsageRequest }>;
  return {
    mysql,
    ssh,
    accounts,
    secrets,
    remote,
    usage,
    records,
    credentials,
    finishes,
    failCredential: (error: ApiError | null) => (credentialFailure = error),
    root,
    database,
    approvals,
    approvalService,
    consent,
    readonly,
    tools,
    context,
    runtime,
    logs,
    get ops() {
      return ops;
    },
    /** 模拟本机服务重启：换一个新的 OpsTools（内存里记的都没了，只剩审批表）。 */
    restart: () => {
      ops = makeOps();
      tools.setOpsTools(ops);
    },
    text,
    isError,
    call,
    pendingCard,
    projectSession,
  };
}

describe("挂在哪些会话上（K16）", () => {
  it("有分配给我的账号：项目会话挂 4 个运维工具，开场写一句、不列清单", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const start = h.runtime.threadStarts.find((item) => item.sessionId === session.id)!;
    expect(start.dynamicTools?.map((tool) => tool.name)).toEqual(expect.arrayContaining(["suduo_ops_accounts", "suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"]));
    expect(start.developerInstructions).toContain("本项目有分配给你的运维账号");
    expect(start.developerInstructions).not.toContain("订单库-只读");
    // 会话信息：运维账号 N 个可用。
    expect(await h.context.describeAsync(session.id)).toMatchObject({ opsAccounts: { available: 4 } });
  });

  it("没有分配、云端不支持（没有 ops_accounts_v1 或接口 404）、云端查不到：一个都不挂", async () => {
    const none = await harness();
    none.accounts.splice(0);
    const empty = await none.projectSession();
    expect(none.runtime.threadStarts.find((item) => item.sessionId === empty.id)!.dynamicTools?.some((tool) => tool.name.startsWith("suduo_ops") || tool.name.startsWith("suduo_mysql"))).toBe(false);
    expect(await none.context.describeAsync(empty.id)).not.toHaveProperty("opsAccounts");
    for (const variant of [{ features: ["ai_collab_v1"] }, { listFails: new ApiError(404, "NOT_FOUND", (t) => t.remote.errorCodes.NOT_FOUND) }, { listFails: new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.unavailable) }]) {
      const h = await harness(variant);
      const session = await h.projectSession();
      const names = h.runtime.threadStarts.find((item) => item.sessionId === session.id)!.dynamicTools!.map((tool) => tool.name);
      expect(names).not.toContain("suduo_ops_accounts");
      expect(h.runtime.threadStarts.at(-1)!.developerInstructions).not.toContain("运维账号");
    }
  });

  it("评审会话只留列账号与查询；并行试做去掉写；委派子会话照挂；讨论里的任务（房间 scope）不挂", () => {
    expect(["suduo_ops_accounts", "suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"].filter((name) => !reviewerDropsTool(name))).toEqual(["suduo_ops_accounts", "suduo_mysql_query"]);
    expect(["suduo_mysql_execute", "suduo_ssh_exec"].every((name) => trialDropsTool(name))).toBe(true);
    expect(["suduo_ops_accounts", "suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"].some((name) => delegateChildDropsTool(name))).toBe(false);
    for (const scope of ["room", "room_requirement", "room_external"] as const) {
      expect(sessionToolSpecs(scope, "zh-CN", { ops: true }).some((spec) => spec.name.includes("mysql") || spec.name.includes("ops"))).toBe(false);
      expect(sessionToolNames(scope).some((name) => name.includes("mysql"))).toBe(false);
    }
    for (const scope of ["requirement", "project", "external"] as const) {
      expect(sessionToolSpecs(scope, "en", { ops: true }).map((spec) => spec.name)).toEqual(expect.arrayContaining(["suduo_ops_accounts", "suduo_ssh_exec"]));
    }
  });

  it("下发给 Agent：列账号只读，三个执行工具标写（让 Agent 来问）；只读档的会话里查询标只读（评审可以查库）", async () => {
    expect(suDuoToolRisk("suduo_ops_accounts")).toBe("read");
    for (const name of ["suduo_mysql_query", "suduo_mysql_execute", "suduo_ssh_exec"]) expect(suDuoToolRisk(name)).toBe("write");
    const h = await harness();
    const session = await h.projectSession();
    const grant = { sessionId: session.id, toolNames: h.runtime.threadStarts.at(-1)!.dynamicTools!.map((tool) => tool.name), toolTimeoutSec: 600 };
    const listed = await h.tools.listTools(grant);
    const hint = (name: string) => (listed.find((tool) => tool.name === name)?.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint;
    expect([hint("ops_accounts"), hint("mysql_query"), hint("mysql_execute"), hint("ssh_exec")]).toEqual([true, false, false, false]);
    expect(listed.find((tool) => tool.name === "mysql_query")!.description).toContain("mysql_execute");
    expect(listed.find((tool) => tool.name === "mysql_query")!.description).not.toContain("suduo_mysql_execute");
    h.readonly.add(session.id);
    const readonlyListed = await h.tools.listTools(grant);
    expect((readonlyListed.find((tool) => tool.name === "mysql_query")!.annotations as { readOnlyHint?: boolean }).readOnlyHint).toBe(true);
    expect((readonlyListed.find((tool) => tool.name === "mysql_execute")!.annotations as { readOnlyHint?: boolean }).readOnlyHint).toBe(false);
  });

  it("调用前闸门：运维执行工具一律要问（不按完全同意放行）；只读档里查询照样往下走、写的拒掉；Claude 钩子同理", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    expect(h.consent.preCall(session.id, "mysql_execute")).toMatchObject({ verdict: "ask" });
    expect(h.consent.preCall(session.id, "mysql_query", { readonly: true })).toMatchObject({ verdict: "ask", entry: { readonlyAllowed: true } });
    expect(h.consent.preCall(session.id, "ssh_exec", { readonly: true })).toMatchObject({ verdict: "deny", reason: "readonly" });
    expect(h.consent.preCall(session.id, "ops_accounts", { readonly: true })).toMatchObject({ verdict: "allow", reason: "read" });
    expect(suDuoHookDecision("readonly", "write", true)).toBeNull();
    expect(suDuoHookDecision("readonly", "write", false)).toBe("deny");
    expect(suDuoHookDecision("full", "write", true)).toBe("ask");
    expect(staticToolVerdict({ url: "x", token: "t", tools: ["mysql_query"], toolTimeoutSec: 600 } as never, "mysql_query", true)).toMatchObject({ verdict: "ask" });
  });
});

describe("列账号", () => {
  it("编号、类型、名称、环境、只读、主机与库或用户、备注；没有密码", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const listed = h.text(await h.call(session.id, "ops_accounts", {}));
    expect(listed).toContain("本项目分配给你的运维账号（4 个）");
    expect(listed).toContain(`- id: ${ACCOUNT.roProd} · MySQL · 订单库-只读 · 生产 · 只读 · ro_order@127.0.0.1:${String(h.mysql.port)} · 库 order`);
    expect(listed).toContain("备注：只看日志，别重启服务");
    expect(listed).toContain("mysql_query");
    expect(listed).not.toContain(MYSQL_PASSWORD);
    expect(listed).not.toContain(SSH_PASSWORD);
    // 管理员看到的是全部账号：只留分配里有自己的。
    h.accounts.splice(0, h.accounts.length, { ...h.accounts[0]!, assignees: [] }, { ...h.accounts[1]!, assignees: [{ user: USER, assignedBy: USER, assignedAt: "", revealCount: 0, lastRevealedAt: null, useCount: 0, lastUsedAt: null } as never] });
    const admin = h.text(await h.call(session.id, "ops_accounts", {}));
    expect(admin).toContain("（1 个）");
    expect(admin).toContain("订单库-测试");
    expect(admin).not.toContain("订单库-只读");
  });
});

describe("确认策略：工具服务兜底（Agent 没来问）", () => {
  it("非生产查询直接执行：取凭据带工具、语句、会话；补结果成功与行数；结果是 columns + 每行一个 JSON 数组", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "rows", columns: ["status", "n"], rows: [["failed", 3]] });
    const session = await h.projectSession();
    const result = await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT status, count(*) n FROM orders GROUP BY status" });
    expect(h.isError(result)).toBe(false);
    const output = h.text(result);
    expect(output).toContain("订单库-测试（MySQL · 测试 · ro_order@127.0.0.1");
    expect(output).toContain('columns: ["status","n"]');
    expect(output).toContain('["failed","3"]');
    expect(h.approvals.listBySession(session.id)).toHaveLength(0);
    expect(h.credentials()).toEqual([
      expect.objectContaining({ accountId: ACCOUNT.test, input: { purpose: "execute", tool: "suduo_mysql_query", statement: "SELECT status, count(*) n FROM orders GROUP BY status", session: expect.objectContaining({ localSessionId: session.id, agent: "codex" }) } }),
    ]);
    expect(h.finishes()).toEqual([expect.objectContaining({ usageId: h.credentials()[0]!.usageId, input: expect.objectContaining({ status: "succeeded", rowCount: 1 }) })]);
    expect(h.mysql.queries).toContain("START TRANSACTION READ ONLY");
  });

  it("生产账号首次查询：出「首次使用」卡（没有完全同意）；同意后执行，本会话之后不再问，重启后也认得（审批表）", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const pending = h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 1" });
    const card = await h.pendingCard(session.id);
    const confirmation = toolCallConfirmationOf(card.requestPayload)!;
    expect(confirmation).toMatchObject({
      tool: "mysql_query",
      channel: "fallback",
      ops: {
        cardKind: "prod_first_use",
        fullConsentOffered: false,
        statement: "SELECT 1",
        account: { id: ACCOUNT.roProd, kind: "mysql", name: "订单库-只读", environment: "prod", readOnly: true, host: "127.0.0.1", database: "order", username: "ro_order", note: "只读，查订单" },
      },
    });
    expect((card.requestPayload as { options: Array<{ decision: string }> }).options.map((option) => option.decision)).toEqual(["accept", "decline"]);
    await expect(h.approvalService.decide(card.id, { decision: "acceptForSession" })).rejects.toMatchObject({ statusCode: 400 });
    await h.approvalService.decide(card.id, { decision: "accept" });
    expect(h.isError(await pending)).toBe(false);
    expect(h.isError(await h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 2" }))).toBe(false);
    h.restart();
    expect(h.isError(await h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 3" }))).toBe(false);
    expect(h.approvals.listBySession(session.id)).toHaveLength(1);
    // 另一个会话还是要问。
    const other = await h.projectSession();
    void h.call(other.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 1" });
    expect(toolCallConfirmationOf((await h.pendingCard(other.id)).requestPayload)?.ops?.cardKind).toBe("prod_first_use");
  });

  it("SSH 生产写：每次出卡、没有完全同意；同意后拿到退出码与输出；完全同意不覆盖", async () => {
    const h = await harness();
    h.ssh.handler = () => ({ stdout: "12\n", exitCode: 0 });
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    for (let round = 0; round < 2; round += 1) {
      const pending = h.call(session.id, "ssh_exec", { account: ACCOUNT.sshProd, command: "grep -c 'pay failed' /var/log/app/2026-10-24.log" });
      const card = await h.pendingCard(session.id);
      expect(toolCallConfirmationOf(card.requestPayload)!.ops).toMatchObject({ cardKind: "prod_write", fullConsentOffered: false, account: { name: "应用服务器-日志", kind: "ssh", environment: "prod", username: "deploy" } });
      expect((card.requestPayload as { options: Array<{ decision: string }> }).options.map((option) => option.decision)).toEqual(["accept", "decline"]);
      await h.approvalService.decide(card.id, { decision: "accept" });
      const output = h.text(await pending);
      expect(output).toContain("退出码 0");
      expect(output).toContain("12");
    }
    expect(h.ssh.commands).toHaveLength(2);
    expect(h.finishes().map((entry) => entry.input)).toEqual([expect.objectContaining({ status: "succeeded", exitCode: 0 }), expect.objectContaining({ status: "succeeded", exitCode: 0 })]);
  });

  it("非生产写：卡上有完全同意；点了之后非生产写不再问，生产写照样问", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "ok", affectedRows: 2 });
    const session = await h.projectSession();
    const first = h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE orders SET status = 'x' WHERE id < 3" });
    const card = await h.pendingCard(session.id);
    expect(toolCallConfirmationOf(card.requestPayload)!.ops).toMatchObject({ cardKind: "write", fullConsentOffered: true });
    expect((card.requestPayload as { options: Array<{ decision: string }> }).options.map((option) => option.decision)).toEqual(["accept", "acceptForSession", "decline"]);
    await h.approvalService.decide(card.id, { decision: "acceptForSession" });
    expect(h.text(await first)).toContain("影响 2 行");
    expect(h.text(await h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "DELETE FROM tmp" }))).toContain("影响 2 行");
    expect(h.text(await h.call(session.id, "ssh_exec", { account: ACCOUNT.sshDev, command: "uptime" }))).toContain("退出码 0");
    expect(h.approvals.listBySession(session.id)).toHaveLength(1);
    void h.call(session.id, "ssh_exec", { account: ACCOUNT.sshProd, command: "uptime" });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops?.cardKind).toBe("prod_write");
  });

  it("只读账号执行写：直接拒、不出卡，记一条「被拒」", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const result = await h.call(session.id, "mysql_execute", { account: ACCOUNT.roProd, sql: "UPDATE orders SET a = 1" });
    expect(h.isError(result)).toBe(true);
    expect(h.text(result)).toBe("这个账号由管理员标为只读，不能执行写语句。");
    expect(h.approvals.listBySession(session.id)).toHaveLength(0);
    expect(h.credentials()).toHaveLength(0);
    await vi.waitFor(() => expect(h.records()).toEqual([expect.objectContaining({ accountId: ACCOUNT.roProd, tool: "suduo_mysql_execute", status: "rejected", error: "read_only_account" })]));
  });

  it("账号类型与工具不符：说明该用哪个工具", async () => {
    const h = await harness();
    const session = await h.projectSession();
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.sshDev, sql: "SELECT 1" }))).toContain("「开发机」是 SSH 账号");
  });

  it("旧的 dynamicTools 通道（工具服务地址还没有时）：同样执行并回包，结果不按 12000 字截断", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "rows", columns: ["v"], rows: Array.from({ length: 30 }, () => ["x".repeat(900)]) });
    const session = await h.projectSession();
    const threadId = h.runtime.threadStarts.findIndex((start) => start.sessionId === session.id) + 1;
    h.tools.handle({
      source: "runtime:codex-local",
      type: "tool.call-requested",
      payload: { callRef: "call-1", connectionId: "conn-1", requestId: "1", callId: "call-1", turnId: "turn-1", tool: "suduo_mysql_query", arguments: { account: ACCOUNT.test, sql: "SELECT v FROM t" } },
      threadRef: { runtimeId: h.runtime.runtimeId, runtimeKind: h.runtime.runtimeKind, threadId: `thread-${String(threadId)}` },
      turnRef: null,
      ts: Date.now(),
    } as RuntimeEventDraft);
    await vi.waitFor(() => expect(h.runtime.responses).toHaveLength(1));
    const reply = h.runtime.responses[0]!;
    expect(reply.success).toBe(true);
    const text = reply.contentItems.map((item) => (item.type === "inputText" ? item.text : "")).join("");
    expect(text.length).toBeGreaterThan(12_000);
    expect(text).not.toContain(MYSQL_PASSWORD);
  });

  it("查询工具收到非读语句：直接拒，提示改用执行工具；不取凭据", async () => {
    const h = await harness();
    const session = await h.projectSession();
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "DELETE FROM orders" }))).toBe("这条语句不是只读语句，请改用 mysql_execute。");
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1; SELECT 2" }))).toBe("一次只能执行一条语句，请分开调用。");
    expect(h.credentials()).toHaveLength(0);
  });

  it("只读档：查询照常（非生产直接执行），写一律拒", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.readonly.add(session.id);
    expect(h.isError(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }))).toBe(false);
    expect(h.text(await h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" }))).toContain("只读档");
    expect(h.text(await h.call(session.id, "ssh_exec", { account: ACCOUNT.sshDev, command: "uptime" }))).toContain("只读档");
    expect(h.approvals.listBySession(session.id)).toHaveLength(0);
  });

  it("取消分配之后：下一次调用回「已不再分配给你」，记一条被拒；用账号名也认（唯一时）", async () => {
    const h = await harness();
    const session = await h.projectSession();
    expect(h.isError(await h.call(session.id, "mysql_query", { account: "订单库-测试", sql: "SELECT 1" }))).toBe(false);
    h.accounts.splice(h.accounts.findIndex((entry) => entry.id === ACCOUNT.test), 1);
    const result = await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" });
    expect(h.text(result)).toContain("这个账号已不再分配给你");
    await vi.waitFor(() => expect(h.records()).toEqual([expect.objectContaining({ accountId: ACCOUNT.test, status: "rejected", error: "not_assigned" })]));
  });

  it("用户拒绝 / 等确认超时：不执行，记一条「未同意」", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const pending = h.call(session.id, "ssh_exec", { account: ACCOUNT.sshProd, command: "systemctl restart app" });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "decline" });
    expect(h.text(await pending)).toBe("用户没有同意，这次没有执行。");
    expect(h.ssh.commands).toHaveLength(0);
    await vi.waitFor(() => expect(h.records()).toEqual([expect.objectContaining({ accountId: ACCOUNT.sshProd, status: "declined", statement: "systemctl restart app", error: "decline" })]));
  });

  it("账号没填凭据：回「管理员还没给这个账号填写密码」，不去连；补结果为失败", async () => {
    const h = await harness();
    h.secrets.set(ACCOUNT.test, null);
    const session = await h.projectSession();
    const before = h.mysql.connections;
    const result = await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" });
    expect(h.text(result)).toContain("管理员还没给这个账号");
    expect(h.mysql.connections).toBe(before);
    expect(h.finishes()).toEqual([expect.objectContaining({ input: expect.objectContaining({ status: "failed", error: "secret_missing" }) })]);
  });

  it("云端不是 HTTPS（403 OPS_INSECURE_TRANSPORT）、已不分配（404）：说清楚并记一条", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.failCredential(new ApiError(403, "OPS_INSECURE_TRANSPORT", (t) => t.remote.errorCodes.OPS_INSECURE_TRANSPORT));
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }))).toBe("服务器未启用 HTTPS，运维账号不可用；请部署方配置 HTTPS。");
    h.failCredential(new ApiError(404, "OPS_NOT_ASSIGNED", (t) => t.remote.errorCodes.OPS_NOT_ASSIGNED));
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }))).toContain("已不再分配给你");
    await vi.waitFor(() => expect(h.records().map((record) => [record.status, record.error])).toEqual([["failed", "OPS_INSECURE_TRANSPORT"], ["rejected", "OPS_NOT_ASSIGNED"]]));
  });

  it("执行报错：按类说明（认证失败写账号名、连不上写主机端口），抹掉密码；补结果为失败", async () => {
    const h = await harness();
    h.secrets.set(ACCOUNT.test, { password: "wrong-" + MYSQL_PASSWORD });
    const session = await h.projectSession();
    const auth = h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }));
    expect(auth).toBe("账号或密码不对，请联系管理员检查「订单库-测试」。");
    h.accounts[1] = { ...h.accounts[1]!, connection: { ...h.accounts[1]!.connection, port: 1 } } as OpsAccountDto;
    const unreachable = h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }));
    expect(unreachable).toContain("你这台电脑连不到 127.0.0.1:1（拒绝连接）");
    for (const entry of h.finishes()) expect(JSON.stringify(entry)).not.toContain(MYSQL_PASSWORD);
    expect(h.finishes().map((entry) => entry.input.status)).toEqual(["failed", "failed"]);
    expect(JSON.stringify(h.logs)).not.toContain(MYSQL_PASSWORD);
  });

  it("服务器在明文连接上要完整认证（冒充或没开 TLS）：回「需要加密连接」，不发密码", async () => {
    const h = await harness();
    const evil = await new EvilMysql("full_auth").start();
    cleanups.push(() => evil.close());
    h.accounts[1] = { ...h.accounts[1]!, connection: { ...h.accounts[1]!.connection, port: evil.port } } as OpsAccountDto;
    const session = await h.projectSession();
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }))).toContain("这台 MySQL 需要加密连接才能用「订单库-测试」这个账号登录");
    expect(evil.received.some((packet) => packet.includes(Buffer.from(MYSQL_PASSWORD)))).toBe(false);
    expect(h.finishes().at(-1)!.input).toMatchObject({ status: "failed" });
  });

  it("结果里出现密码也抹掉", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "rows", columns: ["v"], rows: [[`leak ${MYSQL_PASSWORD} here`]] });
    const session = await h.projectSession();
    const output = h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT v FROM t" }));
    expect(output).not.toContain(MYSQL_PASSWORD);
    expect(output).toContain("leak •••• here");
  });
});

describe("确认策略：Agent 调用前来问（出卡前的补充）", () => {
  it("放行与拒绝都不出卡（skip，工具服务再判一次）；要问就带账号预览与对应选项", async () => {
    const h = await harness();
    const session = await h.projectSession();
    expect(await h.tools.cardExtras(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" })).toEqual({ skip: true });
    expect(await h.tools.cardExtras(session.id, "mysql_execute", { account: ACCOUNT.roProd, sql: "UPDATE t SET a = 1" })).toEqual({ skip: true });
    expect(await h.tools.cardExtras(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 1" })).toMatchObject({
      options: [{ decision: "accept" }, { decision: "decline" }],
      ops: { cardKind: "prod_first_use", account: { id: ACCOUNT.roProd } },
    });
    expect(await h.tools.cardExtras(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" })).toMatchObject({
      options: [{ decision: "accept" }, { decision: "acceptForSession" }, { decision: "decline" }],
      ops: { cardKind: "write", fullConsentOffered: true },
    });
    expect(await h.tools.cardExtras(session.id, "ssh_exec", { account: ACCOUNT.sshProd, command: "ls" })).toMatchObject({ options: [{ decision: "accept" }, { decision: "decline" }], ops: { cardKind: "prod_write" } });
  });

  it("同意后的通行票绑定参数：问过的那一条直接执行，换了语句的再问", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "ok", affectedRows: 1 });
    const session = await h.projectSession();
    const args = { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" };
    h.consent.admit(session.id, "mysql_execute", "user", args);
    expect(h.text(await h.call(session.id, "mysql_execute", { ...args }))).toContain("影响 1 行");
    h.consent.admit(session.id, "mysql_execute", "user", args);
    void h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 2" });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops?.statement).toBe("UPDATE t SET a = 2");
  });

  it("Agent 来问的卡被拒绝：记一条「未同意」；被同意：这个生产账号本会话算确认过", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const extras = await h.tools.cardExtras(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 1" });
    const ops = (extras as { ops: unknown }).ops;
    const approval = (decision: string) =>
      ({ id: "ap-1", sessionId: session.id, status: "deciding", decision, requestPayload: { toolCall: { tool: "mysql_query", risk: "write", channel: "agent", arguments: {}, source: { kind: "suduo" }, ops } } }) as unknown as ApprovalRecord;
    h.tools.toolCallDecided(approval("decline"), "decline", false);
    await vi.waitFor(() => expect(h.records()).toEqual([expect.objectContaining({ accountId: ACCOUNT.roProd, tool: "suduo_mysql_query", status: "declined", statement: "SELECT 1" })]));
    h.tools.toolCallDecided(approval("accept"), "accept", false);
    expect(await h.tools.cardExtras(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 2" })).toEqual({ skip: true });
  });
});

describe("复核修正", () => {
  it("卡上的语句太长：给开头与结尾、中间写明省略了多少字（危险的尾巴藏不住）", () => {
    const long = "echo start" + " ".repeat(30_000) + "; rm -rf /srv/app";
    const shown = cardStatement(long);
    expect(shown.clipped).toBe(true);
    expect(shown.text.startsWith("echo start")).toBe(true);
    expect(shown.text.endsWith("; rm -rf /srv/app")).toBe(true);
    expect(shown.text).toContain(`…[${String(long.length - OPS_CARD_STATEMENT_MAX)}]…`);
    // 头、尾、省略字数单独给出：界面按字段渲染，不解析拼起来的文字。
    expect(shown.clipped && [shown.head.length, shown.tail.length, shown.omitted]).toEqual([OPS_CARD_STATEMENT_MAX / 2, OPS_CARD_STATEMENT_MAX / 2, long.length - OPS_CARD_STATEMENT_MAX]);
    expect(shown.clipped && shown.tail.endsWith("; rm -rf /srv/app")).toBe(true);
    expect(cardStatement("SELECT 1")).toEqual({ text: "SELECT 1", clipped: false });
    // 语句里本来就有长得像省略标记的文字：不算截断。
    expect(cardStatement("SELECT 1\n…[5]…\nSELECT 2")).toEqual({ text: "SELECT 1\n…[5]…\nSELECT 2", clipped: false });
  });

  it("出卡前的补充取不到时（超时、出错）运维工具按保守的「同意 / 拒绝」，不给完全同意", () => {
    for (const tool of ["mysql_query", "mysql_execute", "ssh_exec"]) expect(toolCallConfirmOptions(tool).map((option) => option.decision)).toEqual(["accept", "decline"]);
    expect(toolCallConfirmOptions("comment_submit").map((option) => option.decision)).toEqual(["accept", "acceptForSession", "decline"]);
  });

  it("用户同意的是非生产写，执行前账号已被改成生产：通行票不算数，按生产写重新出卡", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const args = { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" };
    const extras = (await h.tools.cardExtras(session.id, "mysql_execute", args)) as { ops: unknown };
    const approval = { id: "ap-x", sessionId: session.id, status: "deciding", decision: "accept", requestPayload: { toolCall: { tool: "mysql_execute", risk: "write", channel: "agent", arguments: args, source: { kind: "suduo" }, ops: extras.ops } } } as unknown as ApprovalRecord;
    h.tools.toolCallDecided(approval, "accept", false);
    h.consent.admit(session.id, "mysql_execute", "user", args);
    h.accounts[1] = { ...h.accounts[1]!, environment: "prod" } as OpsAccountDto;
    void h.call(session.id, "mysql_execute", { ...args });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops).toMatchObject({ cardKind: "prod_write", account: { environment: "prod" } });
  });

  it("「生产账号本会话已确认」只认卡上写着生产的：账号后来才改成生产的，首次查询照样问", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "ok", affectedRows: 1 });
    const session = await h.projectSession();
    const pending = h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "accept" });
    await pending;
    h.accounts[1] = { ...h.accounts[1]!, environment: "prod" } as OpsAccountDto;
    void h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" });
    await vi.waitFor(() => expect(h.approvals.listBySession(session.id).filter((approval) => approval.status === "pending")).toHaveLength(1));
    const card = h.approvals.listBySession(session.id).find((approval) => approval.status === "pending")!;
    expect(toolCallConfirmationOf(card.requestPayload)?.ops?.cardKind).toBe("prod_first_use");
  });

  it("截到上限的输出：末尾停在凭据中间时也遮掉", () => {
    expect(scrubTruncatedTail("…token=Deploy-SSH-Sec", [SSH_PASSWORD])).toBe("…token=••••");
    expect(scrubTruncatedTail("plain output", [SSH_PASSWORD])).toBe("plain output");
  });
});

describe("复核修正（第二轮）", () => {
  it("通行票核对卡上的账号：同意的那张卡是 A，执行时同名找到的是 B（改过名）——重新出卡", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const args = { account: "订单库-测试", sql: "SELECT 1" };
    const ticketCard = (await h.tools.cardExtras(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 1" })) as { ops: { account: Record<string, unknown> } };
    // 卡上是「订单库-只读」（生产），用户同意；之后「订单库-测试」这个名字指向了只读生产库。
    const approval = { id: "ap-y", sessionId: session.id, status: "deciding", decision: "accept", requestPayload: { toolCall: { tool: "mysql_query", risk: "write", channel: "agent", arguments: args, source: { kind: "suduo" }, ops: { ...ticketCard.ops, account: { ...ticketCard.ops.account, id: ACCOUNT.test, environment: "prod" } } } } } as unknown as ApprovalRecord;
    h.tools.toolCallDecided(approval, "accept", false);
    h.consent.admit(session.id, "mysql_query", "user", args);
    h.accounts[1] = { ...h.accounts[1]!, name: "订单库-测试-旧" } as OpsAccountDto;
    h.accounts[0] = { ...h.accounts[0]!, name: "订单库-测试" } as OpsAccountDto;
    void h.call(session.id, "mysql_query", { ...args });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops).toMatchObject({ cardKind: "prod_first_use", account: { id: ACCOUNT.roProd } });
  });

  it("卡上写的连接信息与执行时取到的不同（管理员刚改过）：照常执行，结果里告知", async () => {
    const h = await harness();
    h.mysql.handler = () => ({ type: "ok", affectedRows: 1 });
    const session = await h.projectSession();
    const pending = h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" });
    const card = await h.pendingCard(session.id);
    h.accounts[1] = { ...h.accounts[1]!, connection: { ...h.accounts[1]!.connection, database: "order_v2" } } as OpsAccountDto;
    await h.approvalService.decide(card.id, { decision: "accept" });
    const output = h.text(await pending);
    expect(output).toContain(`注意：确认卡上写的是 ro_order@127.0.0.1:${String(h.mysql.port)}/order，执行时这个账号的连接信息已是 ro_order@127.0.0.1:${String(h.mysql.port)} · 库 order_v2`);
    expect(output).toContain("影响 1 行");
  });

  it("写语句等到超时、SSH 超时：说「已停止等待，结果未知，可能已经生效」，使用记录记 failed + timeout_unknown", async () => {
    const h = await harness({
      executors: {
        mysqlExecute: async () => {
          throw new OpsExecError("timeout", "timed out after 60s", { timeoutSec: 60 });
        },
      },
    });
    h.ssh.handler = () => ({ stdout: "started\n", hang: true });
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    expect(h.text(await h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE big SET a = 1" }))).toBe("等了 60 秒还没结束，已停止等待：结果未知，语句可能已经生效。请先查一下再决定要不要重试。");
    const ssh = h.text(await h.call(session.id, "ssh_exec", { account: ACCOUNT.sshDev, command: "long-job", timeoutSec: 1 }));
    expect(ssh).toContain("已停止等待并断开：结果未知，可能已经生效");
    expect(h.finishes().map((entry) => entry.input)).toEqual([
      expect.objectContaining({ status: "failed", error: expect.stringMatching(/^timeout_unknown: /u) }),
      expect.objectContaining({ status: "failed", error: "timeout_unknown" }),
    ]);
  });

  it("同一参数并发调用：一张通行票只放行一次，另一次照样出卡", async () => {
    const h = await harness();
    h.ssh.handler = () => ({ stdout: "ok\n", exitCode: 0 });
    const session = await h.projectSession();
    const args = { account: ACCOUNT.sshProd, command: "uptime" };
    h.consent.admit(session.id, "ssh_exec", "user", args);
    const [first, second] = [h.call(session.id, "ssh_exec", { ...args }), h.call(session.id, "ssh_exec", { ...args })];
    const card = await h.pendingCard(session.id);
    expect(toolCallConfirmationOf(card.requestPayload)?.ops?.cardKind).toBe("prod_write");
    await h.approvalService.decide(card.id, { decision: "decline" });
    const texts = [h.text(await first), h.text(await second)];
    expect(texts.filter((text) => text.includes("退出码 0"))).toHaveLength(1);
    expect(texts.filter((text) => text === "用户没有同意，这次没有执行。")).toHaveLength(1);
    expect(h.ssh.commands).toHaveLength(1);
  });

  it("测试连接报错不含密码（整段结果里找不到密码的任何 6 字以上片段）", async () => {
    const h = await harness();
    const wrongPassword = "Wr0ng-" + MYSQL_PASSWORD;
    const result = await h.ops.test({ kind: "mysql", connection: { host: "127.0.0.1", port: h.mysql.port, username: "ro_order", tls: "off" }, secret: { password: wrongPassword } }, "zh-CN");
    expect(result).toMatchObject({ outcome: "failed", errorKind: "auth_failed", tlsFingerprint: null, tlsFingerprintMatches: null });
    const serialized = JSON.stringify(result);
    for (let start = 0; start + 6 <= wrongPassword.length; start += 1) expect(serialized).not.toContain(wrongPassword.slice(start, start + 6));
  });

  it("MySQL 账号固定了证书指纹：连接信息带给执行器；冒充的服务器拿不到认证数据，工具回「服务器证书指纹不符」", async () => {
    const h = await harness();
    const genuine = testCertificate("genuine");
    const impostor = await new TlsMysql(testCertificate("impostor"), "ok").start();
    cleanups.push(() => impostor.close());
    h.accounts[1] = { ...h.accounts[1]!, connection: { ...h.accounts[1]!.connection, port: impostor.port, tlsFingerprint: genuine.fingerprint } } as OpsAccountDto;
    const session = await h.projectSession();
    const output = h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" }));
    expect(output).toContain("服务器证书指纹不符，可能被冒充或服务器换了证书");
    expect(output).toContain(genuine.fingerprint);
    expect(impostor.received).toHaveLength(1);
    expect(h.finishes().at(-1)!.input).toMatchObject({ status: "failed", error: expect.stringMatching(/^tls_fingerprint_mismatch/u) });
    // 测试连接：带回这次的证书指纹，并说明不符。
    const tested = await h.ops.test({ kind: "mysql", connection: { host: "127.0.0.1", port: impostor.port, username: "ro_order", tls: "off", tlsFingerprint: genuine.fingerprint }, secret: { password: MYSQL_PASSWORD } }, "zh-CN");
    expect(tested).toMatchObject({ outcome: "failed", errorKind: "tls_fingerprint_mismatch", tlsFingerprint: testCertificate("impostor").fingerprint, tlsFingerprintMatches: false });
  });
});

describe("合入前复核修正", () => {
  /** 生产首次使用卡出来就同意，返回调用结果。 */
  async function acceptFirstUse(h: Awaited<ReturnType<typeof harness>>, sessionId: string, sql: string) {
    const pending = h.call(sessionId, "mysql_query", { account: ACCOUNT.roProd, sql });
    const card = await h.pendingCard(sessionId);
    expect(toolCallConfirmationOf(card.requestPayload)?.ops?.cardKind).toBe("prod_first_use");
    await h.approvalService.decide(card.id, { decision: "accept" });
    return pending;
  }
  const pendingCount = (h: Awaited<ReturnType<typeof harness>>, sessionId: string) => h.approvals.listBySession(sessionId).filter((approval) => approval.status === "pending").length;

  it("「生产账号已确认」按账号 + 连接信息认：管理员把账号改指向别的库 / 主机后重新问首次使用，重启后也一样", async () => {
    const h = await harness();
    const session = await h.projectSession();
    expect(h.isError(await acceptFirstUse(h, session.id, "SELECT 1"))).toBe(false);
    expect(h.isError(await h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 2" }))).toBe(false);
    expect(pendingCount(h, session.id)).toBe(0);
    // 改了库：重新问。
    h.accounts[0] = { ...h.accounts[0]!, connection: { ...h.accounts[0]!.connection, database: "order_archive" } } as OpsAccountDto;
    expect(h.isError(await acceptFirstUse(h, session.id, "SELECT 3"))).toBe(false);
    // 重启后（只剩审批表）：同样按连接信息认（连接信息没变就不再问）。
    h.restart();
    h.accounts[0] = { ...h.accounts[0]!, connection: { ...h.accounts[0]!.connection, host: "127.0.0.1" } } as OpsAccountDto;
    expect(h.isError(await h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 4" }))).toBe(false);
    expect(pendingCount(h, session.id)).toBe(0);
    // 换了用户名：重新问。
    h.accounts[0] = { ...h.accounts[0]!, connection: { ...h.accounts[0]!.connection, username: "ro_order_v2" } } as OpsAccountDto;
    void h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 5" });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops?.cardKind).toBe("prod_first_use");
  });

  it("分配中断过（这次调用时不在分配里）之后再分配回来：同一会话重新问首次使用", async () => {
    const h = await harness();
    const session = await h.projectSession();
    await acceptFirstUse(h, session.id, "SELECT 1");
    const roProd = h.accounts[0]!;
    h.accounts.splice(0, 1);
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 2" }))).toContain("已不再分配给你");
    h.accounts.unshift(roProd);
    void h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 3" });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops?.cardKind).toBe("prod_first_use");
  });

  it("分配中断由云端推送看出来（两次调用之间取消又分配回来）、或取凭据时云端说不再分配：之后都重新问", async () => {
    const h = await harness();
    const session = await h.projectSession();
    await acceptFirstUse(h, session.id, "SELECT 1");
    const roProd = h.accounts[0]!;
    h.accounts.splice(0, 1);
    h.ops.accountsChanged(PROJECT);
    await vi.waitFor(() => expect(h.remote.listOpsAccounts.mock.calls.length).toBeGreaterThanOrEqual(3));
    h.accounts.unshift(roProd);
    void h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 2" });
    const card = await h.pendingCard(session.id);
    expect(toolCallConfirmationOf(card.requestPayload)?.ops?.cardKind).toBe("prod_first_use");
    await h.approvalService.decide(card.id, { decision: "accept" });
    // 取凭据时云端说已不再分配（元数据还没跟上）：也算中断过。
    h.failCredential(new ApiError(404, "OPS_NOT_ASSIGNED", (t) => t.remote.errorCodes.OPS_NOT_ASSIGNED));
    await vi.waitFor(() => expect(pendingCount(h, session.id)).toBe(0));
    expect(h.text(await h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 3" }))).toContain("已不再分配给你");
    h.failCredential(null);
    void h.call(session.id, "mysql_query", { account: ACCOUNT.roProd, sql: "SELECT 4" });
    expect(toolCallConfirmationOf((await h.pendingCard(session.id)).requestPayload)?.ops?.cardKind).toBe("prod_first_use");
  });

  it("执行时限扣掉等确认用掉的时间：MySQL 执行的时限取 min(60 秒, 剩下的预算)", async () => {
    const seen: number[] = [];
    const h = await harness({
      executors: {
        mysqlExecute: async (_target, _sql, limits = {}) => {
          seen.push(limits.timeoutMs ?? -1);
          return { affectedRows: 1, changedRows: null, insertId: null, warningCount: 0, warnings: [], info: null, resultSet: null, durationMs: 1 };
        },
      },
    });
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    await h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 1" });
    await h.call(session.id, "mysql_execute", { account: ACCOUNT.test, sql: "UPDATE t SET a = 2" }, new AbortController().signal, 40);
    expect(seen[0]).toBe(60_000);
    // 40 秒的调用上限减 15 秒余量：剩下约 25 秒。
    expect(seen[1]).toBeLessThanOrEqual(25_000);
    expect(seen[1]).toBeGreaterThan(20_000);
  });

  it("剩下的预算不够（少于 5 秒）：不执行、不取凭据，回「等待确认用掉了大部分时间」并记一条未执行", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    // 19 秒的调用上限减 15 秒余量：只剩约 4 秒。
    const result = await h.call(session.id, "ssh_exec", { account: ACCOUNT.sshDev, command: "uptime" }, new AbortController().signal, 19);
    expect(h.text(result)).toBe("等待确认用掉了大部分时间，这次没有执行，请重新调用。");
    expect(h.credentials()).toHaveLength(0);
    expect(h.ssh.commands).toHaveLength(0);
    await vi.waitFor(() => expect(h.records()).toEqual([expect.objectContaining({ accountId: ACCOUNT.sshDev, status: "failed", error: "budget_exhausted" })]));
  });

  it("SSH 的时限同样取 min(timeoutSec, 剩下的预算)：到点停止等待，说出实际的秒数", async () => {
    const h = await harness();
    h.ssh.handler = () => ({ stdout: "started\n", hang: true });
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    const started = Date.now();
    const output = h.text(await h.call(session.id, "ssh_exec", { account: ACCOUNT.sshDev, command: "long-job", timeoutSec: 600 }, new AbortController().signal, 21));
    expect(Date.now() - started).toBeLessThan(9_000);
    expect(output).toMatch(/命令超过 [56] 秒还没结束，已停止等待并断开/u);
  }, 20_000);
});

describe("凭据不落盘（R4、K15）", () => {
  it("执行前后扫数据目录（含 SQLite 文件）与日志：没有密码字符串", async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "suduo-ops-disk-")));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const h = await harness({ dataDir });
    h.mysql.handler = () => ({ type: "rows", columns: ["n"], rows: [[1]] });
    h.ssh.handler = () => ({ stdout: "ok\n", exitCode: 0 });
    const session = await h.projectSession();
    const scan = () => {
      const hits: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) walk(path);
          else {
            const content = readFileSync(path);
            for (const secret of [MYSQL_PASSWORD, SSH_PASSWORD]) if (content.includes(secret)) hits.push(`${path}: ${secret}`);
          }
        }
      };
      walk(dataDir);
      return hits;
    };
    expect(scan()).toEqual([]);
    await h.call(session.id, "mysql_query", { account: ACCOUNT.test, sql: "SELECT 1" });
    const pending = h.call(session.id, "ssh_exec", { account: ACCOUNT.sshProd, command: "uptime" });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "accept" });
    await pending;
    await h.ops.reveal(ACCOUNT.test);
    h.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(scan()).toEqual([]);
    const rows = JSON.stringify(h.database.prepare("SELECT * FROM approvals").all()) + JSON.stringify(h.database.prepare("SELECT * FROM events").all());
    expect(rows).not.toContain(MYSQL_PASSWORD);
    expect(rows).not.toContain(SSH_PASSWORD);
    expect(JSON.stringify(h.logs)).not.toContain(SSH_PASSWORD);
  });
});

describe("查看密码与测试连接（本机接口）", () => {
  it("查看密码：现取（purpose reveal），显示 30 秒", async () => {
    const h = await harness();
    expect(await h.ops.reveal(ACCOUNT.test)).toMatchObject({ accountId: ACCOUNT.test, secret: { password: MYSQL_PASSWORD }, displaySeconds: 30 });
    expect(h.credentials().at(-1)!.input).toEqual({ purpose: "reveal" });
  });

  it("测试连接：表单的值直接测（不经云端）；已保存账号取一次凭据（purpose test）；SSH 没指纹只取指纹不登录", async () => {
    const h = await harness();
    const form = await h.ops.test({ kind: "mysql", connection: { host: "127.0.0.1", port: h.mysql.port, username: "ro_order", tls: "off" }, secret: { password: MYSQL_PASSWORD } }, "zh-CN");
    expect(form).toMatchObject({ outcome: "connected", serverVersion: "8.4.0-fake", secretSource: "form" });
    expect(h.credentials()).toHaveLength(0);
    const saved = await h.ops.test({ accountId: ACCOUNT.sshProd }, "zh-CN");
    expect(saved).toMatchObject({ outcome: "connected", hostKeyFingerprint: h.ssh.fingerprint, fingerprintMatches: true, secretSource: "saved" });
    expect(h.credentials().at(-1)!.input).toEqual({ purpose: "test" });
    const before = h.ssh.authAttempts.length;
    const probe = await h.ops.test({ kind: "ssh", connection: { host: "127.0.0.1", port: h.ssh.port, username: "deploy", auth: "password" } }, "zh-CN");
    expect(probe).toMatchObject({ outcome: "fingerprint_only", hostKeyFingerprint: h.ssh.fingerprint });
    expect(h.ssh.authAttempts.length).toBe(before);
    const wrong = await h.ops.test({ kind: "mysql", connection: { host: "127.0.0.1", port: h.mysql.port, username: "ro_order", tls: "off" }, secret: { password: "nope-" + MYSQL_PASSWORD } }, "en");
    expect(wrong).toMatchObject({ outcome: "failed", errorKind: "auth_failed" });
    expect(wrong.message).not.toContain(MYSQL_PASSWORD);
  });
});

describe("云端推送", () => {
  it("运维账号变动、成员变动的事件让缓存失效；其他事件不管", () => {
    expect(opsCacheSignal({ event: "message", data: JSON.stringify({ type: "ops_accounts.changed", projectId: PROJECT }) })).toEqual({ projectId: PROJECT });
    expect(opsCacheSignal({ event: "message", data: JSON.stringify({ type: "project.members_changed", projectId: PROJECT, userId: "u" }) })).toEqual({ projectId: PROJECT });
    expect(opsCacheSignal({ event: "message", data: JSON.stringify({ type: "requirement.updated", projectId: PROJECT }) })).toBeNull();
  });
});
