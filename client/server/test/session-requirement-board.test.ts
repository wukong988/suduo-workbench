import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  RequirementCreatePreviewDto,
  RespondToolCallInput,
  RuntimeEventDraft,
  StartThreadInput,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import { toolCallConfirmationOf } from "@suduo/client-contracts";
import type { CreateRequirementRequest, RequirementDto } from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { ApprovalService } from "../src/application/approval-service.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { RequirementsV2Service } from "../src/application/requirements-v2-service.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { SessionService } from "../src/application/session-service.js";
import {
  delegateChildDropsTool,
  mcpToolSpecs,
  reviewerDropsTool,
  sessionToolNames,
  suDuoToolRisk,
  trialDropsTool,
} from "../src/application/session-tools/catalog.js";
import { RequirementBoardTools } from "../src/application/session-tools/requirement-board-tools.js";
import { createMembershipProbe } from "../src/application/session-tools/membership-probe.js";
import { RequirementTools } from "../src/application/session-tools/requirement-tools.js";
import { SessionContextService } from "../src/application/session-tools/session-context.js";
import { SessionToolService } from "../src/application/session-tools/session-tool-service.js";
import { ToolConsentService } from "../src/application/session-tools/tool-consent.js";
import { toolCardPreviews } from "../src/infrastructure/mcp/tool-gate.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { WorkspaceMappingRepository } from "../src/infrastructure/db/repositories/workspace-mapping-repository.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import { REMOTE_ROUTE_MISSING, type RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";

/**
 * 会话里查需求与建需求：两个工具挂在哪些会话上、查需求的条件与翻页、建需求的参数（不对不出卡）、兜底确认卡上的预览
 * （项目、创建人、负责人、同名提示）、同意 / 拒绝 / 完全同意 / 通行票 / 只读档、云端失败时说清有没有建成。对着假的需求服务。
 */

const PROJECT = "proj-1";
const USER = { id: "user-1", displayName: "小苏" };
const MEMBERS = [USER, { id: "user-2", displayName: "陈思远" }, { id: "user-3", displayName: "Alex" }, { id: "user-4", displayName: " alex" }];
/** 全站注册了、但不在这个项目里的人：负责人只在项目成员里找（项目成员与角色 K7）。 */
const OUTSIDER = { id: "user-9", displayName: "外人" };
const memberOf = (user: { id: string; displayName: string }, index: number) => ({
  userId: user.id,
  loginName: `login-${user.id}`,
  displayName: user.displayName,
  role: index === 0 ? "admin" : "member",
  addedBy: null,
  addedAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
});
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function requirementOf(number: number, patch: Partial<RequirementDto> = {}): RequirementDto {
  return {
    id: `req-${String(number)}`,
    projectId: PROJECT,
    number,
    title: `需求 ${String(number)}`,
    summary: "",
    status: "draft",
    assignee: null,
    priority: null,
    commentCount: 0,
    attachmentCount: 0,
    createdBy: USER,
    updatedBy: USER,
    createdAt: "2026-10-18T01:00:00.000Z",
    updatedAt: "2026-10-18T01:00:00.000Z",
    version: 1,
    ...patch,
  };
}

class FakeRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  readonly threadStarts: StartThreadInput[] = [];
  /** 旧的 dynamicTools 通道上回给 Codex 的工具结果。 */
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

async function harness(options: { requirements?: RequirementDto[]; confirmAfterMs?: number } = {}) {
  const board = [...(options.requirements ?? [])];
  let nextNumber = Math.max(0, ...board.map((item) => item.number)) + 1;
  const remote = {
    getProject: vi.fn(async (id: string) => ({ id, name: "商城" })),
    getProjectAiRules: vi.fn(async () => ({ version: 0, content: "" })),
    getExternalBoard: vi.fn(async () => ({ board: null })),
    listUsers: vi.fn(async () => ({ items: [...MEMBERS, OUTSIDER] })),
    listProjectMembers: vi.fn(async (): Promise<{ items: Array<ReturnType<typeof memberOf>> }> => ({ items: MEMBERS.map(memberOf) })),
    me: vi.fn(async () => ({ ...USER, loginName: "xiaosu", createdAt: "2026-10-01T00:00:00.000Z" })),
    listRequirements: vi.fn(async (_projectId: string, query: Record<string, string | undefined>) => {
      const search = query["search"]?.toLowerCase();
      const priorities = query["priority"]?.split(",");
      const items = board.filter(
        (item) =>
          (search === undefined || item.title.toLowerCase().includes(search) || item.summary.toLowerCase().includes(search)) &&
          (query["status"] === undefined || item.status === query["status"]) &&
          (priorities === undefined || priorities.includes(item.priority ?? "none")) &&
          (query["assignee"] === undefined ||
            (query["assignee"] === "me" ? item.assignee?.id === USER.id : query["assignee"] === "none" ? item.assignee === null : item.assignee?.id === query["assignee"])),
      );
      const start = Number(query["cursor"] ?? "0");
      const limit = Number(query["limit"] ?? "50");
      const page = items.slice(start, start + limit);
      return { items: page, nextCursor: start + limit < items.length ? String(start + limit) : null };
    }),
    createRequirement: vi.fn(async (projectId: string, input: CreateRequirementRequest): Promise<RequirementDto> => {
      const assignee = MEMBERS.find((member) => member.id === input.assigneeId) ?? null;
      const created = requirementOf(nextNumber, {
        projectId,
        title: input.title,
        summary: input.summary ?? "",
        status: input.status ?? "draft",
        priority: input.priority ?? null,
        assignee,
      });
      nextNumber += 1;
      board.unshift(created);
      return created;
    }),
  };

  const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-req-board-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const database = openBetterSqlite3Database(":memory:");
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
  const context = new SessionContextService({ sessions, projects, projectRefs, refs, remote: remote as never });
  const runtime = new FakeRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const supervisor = new RuntimeSupervisor(registry);
  const sessionService = new SessionService(database, projects, sessions, threads, supervisor, undefined, undefined, refs, undefined, null, projectRefs);
  const dataDir = join(root, ".v2");
  const settings = new RequirementsSettingsStore(dataDir);
  settings.setBaseUrl("https://requirements.fixture");
  const requirementsV2 = new RequirementsV2Service(
    settings,
    new RequirementsCredentialStore(dataDir),
    remote as unknown as RequirementsRemoteClient,
    mappings,
    projects,
    sessionService,
    refs,
    database,
    context,
  );
  mappings.save({ remoteProjectId: PROJECT, localProjectId: project.id, serverOrigin: "https://requirements.fixture" });
  const grants = new Map<string, string[]>();
  /** 最近从云端读到的项目名（被移出后「你已不在项目 X 里」优先用它）。 */
  const cloudNames = new Map<string, string>();
  const readonly = new Set<string>();
  const consent = new ToolConsentService({
    grantFor: (sessionId) => (grants.has(sessionId) ? { sessionId, toolNames: grants.get(sessionId)!, toolTimeoutSec: 600 } : null),
    approvals,
  });
  const tools = new SessionToolService({
    runtimes: registry,
    threads,
    approvals,
    ledger,
    context,
    sessions,
    tools: new RequirementTools(remote as never),
    boardTools: new RequirementBoardTools(remote as never, { previewTimeoutMs: 1_000 }),
    consent,
    approvalMode: (sessionId) => (readonly.has(sessionId) ? "readonly" : null),
    log: () => undefined,
    mcpDraftAfterMs: options.confirmAfterMs ?? 5_000,
    membership: createMembershipProbe(
      remote as never,
      {
        mappedOnCurrentServer: (remoteProjectId) => mappings.getByRemoteProjectId(remoteProjectId)?.serverOrigin === settings.getBaseUrl(),
        knownProjectName: (remoteProjectId) => cloudNames.get(remoteProjectId) ?? null,
      },
      1_000,
    ),
  });
  const approvalService = new ApprovalService(approvals, threads, registry, ledger);
  approvalService.setToolConfirmationHandler(tools);
  approvalService.setToolConsent(consent);
  const text = (result: unknown) => ((result as { content?: Array<{ type: string; text?: string }> }).content ?? []).map((item) => item.text ?? "").join("\n");
  const call = (sessionId: string, name: string, args: Record<string, unknown>, signal = new AbortController().signal) => {
    const toolNames = grants.get(sessionId) ?? runtime.threadStarts.find((start) => start.sessionId === sessionId)?.dynamicTools?.map((tool) => tool.name) ?? [];
    grants.set(sessionId, toolNames);
    return tools.callTool({ sessionId, toolNames, toolTimeoutSec: 600 }, name, args, { requestKey: `${sessionId}:${name}`, signal });
  };
  const pendingCard = async (sessionId: string) => {
    await vi.waitFor(() => expect(approvals.listBySession(sessionId).some((approval) => approval.status === "pending")).toBe(true));
    return approvals.listBySession(sessionId).find((approval) => approval.status === "pending")!;
  };
  const projectSession = () => requirementsV2.createProjectSession(PROJECT, "zh-CN", {});
  /** 旧的 dynamicTools 通道：Codex 发来 item/tool/call，经运行时变成 tool.call-requested。 */
  const dynamicCall = (sessionId: string, tool: string, args: Record<string, unknown>, callRef: string) => {
    const threadId = runtime.threadStarts.findIndex((start) => start.sessionId === sessionId) + 1;
    tools.handle({
      source: "runtime:codex-local",
      type: "tool.call-requested",
      payload: { callRef, connectionId: "conn-1", requestId: "1", callId: callRef, turnId: "turn-1", tool, arguments: args },
      threadRef: { runtimeId: runtime.runtimeId, runtimeKind: runtime.runtimeKind, threadId: `thread-${String(threadId)}` },
      turnRef: null,
      ts: Date.now(),
    } as RuntimeEventDraft);
  };
  return { remote, board, approvals, approvalService, consent, readonly, tools, runtime, text, call, pendingCard, projectSession, dynamicCall, settings, cloudNames };
}

describe("挂在哪些会话上（R3）", () => {
  it("需求会话、项目会话、从 Lark 行开的会话有查需求与建需求；讨论里的任务会话都没有", () => {
    for (const scope of ["requirement", "project", "external"] as const) {
      expect(sessionToolNames(scope)).toEqual(expect.arrayContaining(["suduo_requirement_list", "suduo_requirement_create"]));
    }
    for (const scope of ["room", "room_requirement", "room_external"] as const) {
      expect(sessionToolNames(scope)).not.toContain("suduo_requirement_list");
      expect(sessionToolNames(scope)).not.toContain("suduo_requirement_create");
    }
  });

  it("建需求是写、查需求是只读；委派子会话、评审会话、并行试做不挂建需求，查需求照挂", () => {
    expect(suDuoToolRisk("suduo_requirement_create")).toBe("write");
    expect(suDuoToolRisk("suduo_requirement_list")).toBe("read");
    for (const drops of [delegateChildDropsTool, reviewerDropsTool, trialDropsTool]) {
      expect(drops("suduo_requirement_create")).toBe(true);
      expect(drops("suduo_requirement_list")).toBe(false);
    }
  });

  it("经 MCP 下发：名字去掉前缀，说明里提到的工具名也换成 MCP 名；建需求的 schema 要求标题", () => {
    const specs = mcpToolSpecs("project", "zh-CN");
    const create = specs.find((spec) => spec.name === "requirement_create")!;
    expect(create.description).toContain("requirement_list");
    expect(create.description).not.toContain("suduo_requirement_list");
    expect(create.inputSchema).toMatchObject({ required: ["title"], properties: { status: { enum: expect.arrayContaining(["draft", "on_hold"]) } } });
    expect(specs.some((spec) => spec.name === "requirement_list")).toBe(true);
  });

  it("项目会话建线程时挂上两个工具；会话规则写明只在用户要求时建、先查重", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const start = h.runtime.threadStarts.find((item) => item.sessionId === session.id)!;
    expect(start.dynamicTools?.map((tool) => tool.name)).toEqual(expect.arrayContaining(["suduo_requirement_list", "suduo_requirement_create"]));
    expect(JSON.stringify(start)).toContain("只有用户明确要求把内容登记到 SuDuo 需求看板时才用 suduo_requirement_create");
  });
});

describe("查需求（4.1）", () => {
  it("看板是空的、没有符合条件的分别说明；列出编号、状态、优先级、负责人；条件传给需求服务", async () => {
    const h = await harness();
    const session = await h.projectSession();
    expect(h.text(await h.call(session.id, "requirement_list", {}))).toContain("这个项目的 SuDuo 需求看板上还没有需求");
    h.board.push(
      requirementOf(3, { title: "清理过期优惠券", status: "in_development", priority: "high", assignee: MEMBERS[1]! }),
      requirementOf(2, { title: "订单导出", assignee: USER }),
    );
    const listed = h.text(await h.call(session.id, "requirement_list", {}));
    expect(listed).toContain("本页 2 条");
    expect(listed).toContain("- REQ-3「清理过期优惠券」 · 开发中 · 优先级 高 · 负责人 陈思远");
    expect(listed).toContain("这是最后一页");
    expect(h.text(await h.call(session.id, "requirement_list", { query: "不存在" }))).toContain("没有符合条件的需求");
    await h.call(session.id, "requirement_list", { status: "draft", priority: "none", assignee: "me", query: "订单", limit: 5 });
    expect(h.remote.listRequirements).toHaveBeenLastCalledWith(PROJECT, { status: "draft", priority: "none", assignee: "me", search: "订单", limit: "5" });
    // 按显示名找负责人（不分大小写、去首尾空格）；找不到列出成员；重名不猜。
    await h.call(session.id, "requirement_list", { assignee: " 陈思远 " });
    expect(h.remote.listRequirements).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assignee: "user-2" }));
    const missing = h.text(await h.call(session.id, "requirement_list", { assignee: "小王" }));
    expect(missing).toContain("成员里没有叫「小王」的人");
    expect(missing).toContain("成员有：小苏、陈思远、Alex、 alex");
    expect(h.text(await h.call(session.id, "requirement_list", { assignee: "ALEX" }))).toContain("有 2 个成员都叫「ALEX」");
  });

  it("参数不对说明；还有下一页时首尾都给 cursor，带上 cursor 接着翻；需求服务出错如实说查不到", async () => {
    const h = await harness({ requirements: Array.from({ length: 3 }, (_, index) => requirementOf(index + 1)) });
    const session = await h.projectSession();
    expect(h.text(await h.call(session.id, "requirement_list", { status: "doing" }))).toContain("状态「doing」不对");
    expect(h.text(await h.call(session.id, "requirement_list", { priority: "p0" }))).toContain("优先级「p0」不对");
    expect(h.text(await h.call(session.id, "requirement_list", { limit: 80 }))).toContain("limit 应为 1 到 50 的整数");
    const first = h.text(await h.call(session.id, "requirement_list", { limit: 2 }));
    expect(first.split("还有下一页：cursor=2")).toHaveLength(3);
    expect(h.text(await h.call(session.id, "requirement_list", { limit: "2", cursor: "2" }))).toContain("本页 1 条");
    h.remote.listRequirements.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const failed = await h.call(session.id, "requirement_list", {});
    expect(failed.isError).toBe(true);
    expect(h.text(failed)).toContain("需求列表");
  });
});

describe("建需求（4.2、4.3）", () => {
  it("参数不对直接说明、不出卡；Agent 来问时也不出卡（skip）", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "标题不能为空"],
      [{ title: "   " }, "标题不能为空"],
      [{ title: "x".repeat(201) }, "标题最多 200 字，现在是 201 字"],
      [{ title: "a", summary: "x".repeat(4001) }, "描述最多 4000 字"],
      [{ title: "a", status: "doing" }, "状态「doing」不对"],
      [{ title: "a", priority: "p0" }, "优先级「p0」不对"],
      [{ title: "a", assignee: "小王" }, "成员里没有叫「小王」的人"],
      [{ title: "a", assignee: "alex" }, "有 2 个成员都叫「alex」"],
      [{ title: 12 }, "参数 title 应为文字"],
    ];
    for (const [args, message] of cases) {
      const result = await h.call(session.id, "requirement_create", args);
      expect(result.isError).toBe(true);
      expect(h.text(result)).toContain(message);
      expect(await h.tools.cardExtras(session.id, "requirement_create", args)).toEqual({ skip: true });
    }
    expect(h.approvals.listBySession(session.id)).toHaveLength(0);
    expect(h.remote.createRequirement).not.toHaveBeenCalled();
  });

  it("兜底确认卡带项目、创建人、字段与同名提示；同意后以本人身份建、回编号；拒绝不建", async () => {
    const h = await harness({ requirements: [requirementOf(31, { title: "清理过期优惠券 " })] });
    const session = await h.projectSession();
    const pending = h.call(session.id, "requirement_create", {
      title: "清理过期优惠券",
      summary: "需要人工逐个确认后才能处理",
      priority: "high",
      assignee: "陈思远",
    });
    const card = await h.pendingCard(session.id);
    expect((card.requestPayload as { options: Array<{ id: string }> }).options.map((option) => option.id)).toEqual(["accept", "acceptForSession", "decline"]);
    expect(toolCallConfirmationOf(card.requestPayload)).toMatchObject({
      tool: "requirement_create",
      channel: "fallback",
      requirementCreate: {
        project: { name: "商城" },
        title: "清理过期优惠券",
        summary: "需要人工逐个确认后才能处理",
        status: "draft",
        priority: "high",
        assignee: { name: "陈思远" },
        creator: { name: "小苏" },
        sameTitle: [{ number: 31, title: "清理过期优惠券 " }],
      },
    });
    await h.approvalService.decide(card.id, { decision: "accept" });
    const result = await pending;
    expect(result.isError).toBe(false);
    expect(h.text(result)).toContain("已在 SuDuo 需求看板新建 REQ-32「清理过期优惠券」（草稿 · 优先级 高 · 负责人 陈思远），创建人 小苏");
    expect(h.remote.createRequirement).toHaveBeenCalledWith(PROJECT, {
      title: "清理过期优惠券",
      summary: "需要人工逐个确认后才能处理",
      status: "draft",
      priority: "high",
      assigneeId: "user-2",
    });
    const declined = h.call(session.id, "requirement_create", { title: "订单导出", status: "on_hold", assignee: "me" });
    const second = await h.pendingCard(session.id);
    expect(toolCallConfirmationOf(second.requestPayload)?.requirementCreate).toMatchObject({ status: "on_hold", assignee: { name: "小苏" }, sameTitle: [] });
    await h.approvalService.decide(second.id, { decision: "decline" });
    expect(h.text(await declined)).toContain("用户没有同意建这条需求，没有建");
    expect(h.remote.createRequirement).toHaveBeenCalledTimes(1);
  });

  it("完全同意后不再问；Agent 调用前已问过（通行票）直接建；Agent 来问时的卡带预览", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const first = h.call(session.id, "requirement_create", { title: "第一条" });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "acceptForSession" });
    expect((await first).isError).toBe(false);
    const before = h.approvals.listBySession(session.id).length;
    expect(h.text(await h.call(session.id, "requirement_create", { title: "第二条" }))).toContain("「第二条」");
    expect(h.approvals.listBySession(session.id)).toHaveLength(before);

    const other = await h.projectSession();
    h.call(other.id, "requirement_list", {}); // 登记授予清单
    h.consent.admit(other.id, "requirement_create", "user");
    expect(h.text(await h.call(other.id, "requirement_create", { title: "第三条" }))).toContain("「第三条」");
    expect(h.approvals.listBySession(other.id)).toHaveLength(0);
    const extras = await h.tools.cardExtras(other.id, "requirement_create", { title: "第三条", priority: "low" });
    expect(extras).toMatchObject({
      options: [{ id: "accept" }, { id: "acceptForSession" }, { id: "decline" }],
      requirementCreate: { title: "第三条", priority: "low", creator: { name: "小苏" }, sameTitle: [{ number: 3, title: "第三条" }] },
    });
  });

  it("只读档不执行、不出卡；回合中断按未同意，不建", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.readonly.add(session.id);
    const denied = await h.call(session.id, "requirement_create", { title: "a" });
    expect(h.text(denied)).toContain("只读档");
    expect(h.approvals.listBySession(session.id)).toHaveLength(0);
    h.readonly.delete(session.id);
    const controller = new AbortController();
    const pending = h.call(session.id, "requirement_create", { title: "a" }, controller.signal);
    await h.pendingCard(session.id);
    controller.abort();
    expect(h.text(await pending)).toContain("按没有同意处理，没有建");
    expect(h.remote.createRequirement).not.toHaveBeenCalled();
  });

  it("需求服务明确拒绝说「没建成」；其他失败说结果未确认、先核对别重建；查同名或创建人失败照样出卡并写明", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.consent.grantFullConsent(session.id);
    h.remote.createRequirement.mockRejectedValueOnce(new ApiError(400, "VALIDATION_ERROR", () => "标题太长"));
    expect(h.text(await h.call(session.id, "requirement_create", { title: "a" }))).toContain("没建成：");
    h.remote.createRequirement.mockRejectedValueOnce(new Error("socket hang up"));
    const unknown = h.text(await h.call(session.id, "requirement_create", { title: "a" }));
    expect(unknown).toContain("建需求的结果未确认");
    expect(unknown).toContain("requirement_list");

    const other = await h.projectSession();
    h.call(other.id, "requirement_list", {});
    h.remote.listRequirements.mockRejectedValueOnce(new Error("down"));
    h.remote.me.mockRejectedValueOnce(new Error("down"));
    const extras = await h.tools.cardExtras(other.id, "requirement_create", { title: "b" });
    expect(extras).toMatchObject({ requirementCreate: { creator: null, sameTitle: [], sameTitleUnchecked: true } });
  });

  it("描述太长时卡上只给前 2000 字并标出，建的时候照完整内容", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const summary = "长".repeat(3_000);
    const pending = h.call(session.id, "requirement_create", { title: "长描述", summary });
    const card = await h.pendingCard(session.id);
    const preview = toolCallConfirmationOf(card.requestPayload)?.requirementCreate;
    expect(preview?.summary).toHaveLength(2_000);
    expect(preview?.summaryClipped).toBe(true);
    await h.approvalService.decide(card.id, { decision: "accept" });
    await pending;
    expect((h.remote.createRequirement.mock.calls[0] as [string, { summary: string }])[1].summary).toHaveLength(3_000);
  });
});

describe("独立复核后补的情况", () => {
  it("me / none 不分大小写；关键字太长直接说明；查当前成员失败时说清查的是什么", async () => {
    const h = await harness();
    const session = await h.projectSession();
    await h.call(session.id, "requirement_list", { assignee: "ME" });
    expect(h.remote.listRequirements).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assignee: "me" }));
    await h.call(session.id, "requirement_list", { assignee: "None" });
    expect(h.remote.listRequirements).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assignee: "none" }));
    expect(h.text(await h.call(session.id, "requirement_list", { query: "长".repeat(201) }))).toContain("关键字最多 200 字，现在是 201 字");
    h.consent.grantFullConsent(session.id);
    await h.call(session.id, "requirement_create", { title: "给自己", assignee: "Me" });
    expect(h.remote.createRequirement).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assigneeId: "user-1" }));
    await h.call(session.id, "requirement_create", { title: "不指派", assignee: "NONE" });
    expect(h.remote.createRequirement).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assigneeId: null }));
    h.remote.me.mockRejectedValueOnce(new Error("down"));
    expect(h.text(await h.call(session.id, "requirement_create", { title: "x", assignee: "me" }))).toContain("当前登录的成员");
  });

  it("同名查询翻页：第二页里的同名也找得到；翻了 3 页还有更多时写明「没查全」", async () => {
    const many = Array.from({ length: 160 }, (_, index) => requirementOf(index + 2, { title: `登录相关 ${String(index)}`, summary: "登录" }));
    const h = await harness({ requirements: [...many.slice(0, 70), requirementOf(1, { title: "登录" }), ...many.slice(70)] });
    const session = await h.projectSession();
    h.call(session.id, "requirement_list", {});
    const found = await h.tools.cardExtras(session.id, "requirement_create", { title: "登录" });
    expect(found).toMatchObject({ requirementCreate: { sameTitle: [{ number: 1, title: "登录" }], sameTitleUnchecked: true } });
    // 搜不到更多页时是查全了。
    const few = await harness({ requirements: [requirementOf(1, { title: "登录" }), ...many.slice(0, 60)] });
    const other = await few.projectSession();
    few.call(other.id, "requirement_list", {});
    const complete = await few.tools.cardExtras(other.id, "requirement_create", { title: "登录" });
    expect(complete).toMatchObject({ requirementCreate: { sameTitle: [{ number: 1 }] } });
    expect((complete as { requirementCreate: { sameTitleUnchecked?: boolean } }).requirementCreate.sameTitleUnchecked).toBeUndefined();
  });

  it("兜底卡等太久按未同意，不建；需求服务 5xx / 超时也说结果未确认", async () => {
    const h = await harness({ confirmAfterMs: 200 });
    const session = await h.projectSession();
    expect(h.text(await h.call(session.id, "requirement_create", { title: "没人理" }))).toContain("等用户确认等太久了，按没有同意处理，没有建");
    expect(h.remote.createRequirement).not.toHaveBeenCalled();
    h.consent.grantFullConsent(session.id);
    for (const status of [503, 408]) {
      h.remote.createRequirement.mockRejectedValueOnce(new ApiError(status, "DEPENDENCY_UNAVAILABLE", () => "slow"));
      expect(h.text(await h.call(session.id, "requirement_create", { title: "a" }))).toContain("建需求的结果未确认");
    }
  });

  it("授予清单里没有建需求（委派出来的子会话）时，直接调用也不执行", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const toolNames = sessionToolNames("project").filter((name) => !delegateChildDropsTool(name));
    const result = await h.tools.callTool({ sessionId: session.id, toolNames, toolTimeoutSec: 600 }, "requirement_create", { title: "子会话建的" }, { requestKey: "k", signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    expect(h.text(result)).toContain("SuDuo 没有工具");
    expect(h.remote.createRequirement).not.toHaveBeenCalled();
  });

  it("旧的 dynamicTools 通道：兜底出卡、同意后建并回给 Codex；只读档直接说明", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.dynamicCall(session.id, "suduo_requirement_create", { title: "旧通道建的" }, "call-1");
    const card = await h.pendingCard(session.id);
    expect(toolCallConfirmationOf(card.requestPayload)).toMatchObject({ tool: "requirement_create", channel: "fallback", requirementCreate: { title: "旧通道建的" } });
    await h.approvalService.decide(card.id, { decision: "accept" });
    await vi.waitFor(() => expect(h.runtime.responses.some((response) => response.callRef === "call-1")).toBe(true));
    const answer = h.runtime.responses.find((response) => response.callRef === "call-1")!;
    expect(answer.success).toBe(true);
    expect(JSON.stringify(answer.contentItems)).toContain("已在 SuDuo 需求看板新建");
    h.readonly.add(session.id);
    h.dynamicCall(session.id, "suduo_requirement_create", { title: "只读" }, "call-2");
    await vi.waitFor(() => expect(h.runtime.responses.some((response) => response.callRef === "call-2")).toBe(true));
    expect(JSON.stringify(h.runtime.responses.find((response) => response.callRef === "call-2")!.contentItems)).toContain("只读档");
    expect(h.remote.createRequirement).toHaveBeenCalledTimes(1);
  });

  it("toolCardPreviews：把 Lark 改动与要建的需求放进卡里；不出卡时什么都不放", () => {
    const preview: RequirementCreatePreviewDto = { project: null, title: "t", summary: "", status: "draft", priority: null, assignee: null, creator: null, sameTitle: [] };
    expect(toolCardPreviews({ options: [], requirementCreate: preview })).toEqual({ requirementCreate: preview });
    expect(toolCardPreviews({ options: [] })).toEqual({});
    expect(toolCardPreviews({ skip: true })).toEqual({});
  });
});

describe("项目成员与角色（M2：负责人按项目成员找、已不在项目里）", () => {
  it("负责人只在项目成员里找：全站有、项目里没有的人找不到；显示名对不上时按登录名找", async () => {
    const h = await harness();
    const session = await h.projectSession();
    const outsider = h.text(await h.call(session.id, "requirement_list", { assignee: "外人" }));
    expect(outsider).toContain("成员里没有叫「外人」的人");
    expect(outsider).not.toContain("外人、");
    expect(h.remote.listProjectMembers).toHaveBeenCalledWith(PROJECT);
    expect(h.remote.listUsers).not.toHaveBeenCalled();
    await h.call(session.id, "requirement_list", { assignee: "LOGIN-user-2" });
    expect(h.remote.listRequirements).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assignee: "user-2" }));
  });

  it("较早的云端没有成员接口（框架默认 404）：退回全站用户", async () => {
    const h = await harness();
    const session = await h.projectSession();
    h.remote.listProjectMembers.mockRejectedValue(new ApiError(404, "NOT_FOUND", "找不到", REMOTE_ROUTE_MISSING));
    await h.call(session.id, "requirement_list", { assignee: "外人" });
    expect(h.remote.listRequirements).toHaveBeenLastCalledWith(PROJECT, expect.objectContaining({ assignee: "user-9" }));
  });

  it("被移出项目后：工具失败时问一次项目，云端说不存在 → 回「你已不在这个项目里」，不说成「找不到」；问不到就照原样", async () => {
    const h = await harness();
    const session = await h.projectSession();
    // 非成员访问项目里的任何东西，云端一律回「不存在」。
    h.remote.listRequirements.mockRejectedValue(new ApiError(404, "NOT_FOUND", "找不到"));
    h.remote.getProject.mockRejectedValue(new ApiError(404, "NOT_FOUND", "找不到"));
    const gone = h.text(await h.call(session.id, "requirement_list", {}));
    expect(gone).toContain("你已不在项目「商城」里（被移出或已退出）");
    expect(gone).not.toContain("不存在（可能已删除");
    // 项目名优先用云端读到过的（本机记的名字可能是目录名或旧名），取不到才用本机名（复核低 3）。
    h.cloudNames.set(PROJECT, "商城二期");
    expect(h.text(await h.call(session.id, "requirement_list", {}))).toContain("你已不在项目「商城二期」里");
    h.cloudNames.clear();
    // 还在项目里（项目取得到）：照原样说查不到。
    h.remote.getProject.mockResolvedValue({ id: PROJECT, name: "商城" });
    const missing = h.text(await h.call(session.id, "requirement_list", {}));
    expect(missing).toContain("查不到");
    expect(missing).not.toContain("你已不在");
    // 连不上云端：不确定，照原样。
    h.remote.getProject.mockRejectedValue(new ApiError(503, "DEPENDENCY_UNAVAILABLE", "连不上"));
    expect(h.text(await h.call(session.id, "requirement_list", {}))).not.toContain("你已不在");
    // 换过服务器：这个项目是别的服务器上的（本机为当前服务器没有它的关联），查不到不能说成「你已不在」，也不去问（复核中 1）。
    h.remote.getProject.mockRejectedValue(new ApiError(404, "NOT_FOUND", "找不到"));
    h.remote.getProject.mockClear();
    h.settings.setBaseUrl("https://other-server.fixture");
    const otherServer = h.text(await h.call(session.id, "requirement_list", {}));
    expect(otherServer).not.toContain("你已不在");
    expect(otherServer).toContain("查不到");
    expect(h.remote.getProject).not.toHaveBeenCalled();
    h.settings.setBaseUrl("https://requirements.fixture");
    // 成功的调用不多问一次项目。
    h.remote.listRequirements.mockResolvedValue({ items: [], nextCursor: null });
    h.remote.getProject.mockClear();
    await h.call(session.id, "requirement_list", {});
    expect(h.remote.getProject).not.toHaveBeenCalled();
  });

  it("英文会话的说明是英文；管理类操作被拒时写「只有项目管理员可以这样做」", async () => {
    const { toolFormat } = await import("../src/application/session-tools/format.js");
    expect(toolFormat("zh-CN").reasonOf(new ApiError(403, "PROJECT_ADMIN_REQUIRED", "x"))).toBe("只有项目管理员可以这样做（你在这个项目里是成员）");
    expect(toolFormat("en").reasonOf(new ApiError(403, "PROJECT_ADMIN_REQUIRED", "x"))).toBe("Only project admins can do this (you're a member of this project)");
    expect(toolFormat("en").t.toolReply.dispatch.notInProject("Shop")).toContain("You're no longer in the project “Shop”");
    expect(toolFormat("zh-CN").t.toolReply.dispatch.notInProject(null)).toContain("你已不在这个项目里");
  });
});
