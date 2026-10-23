import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  LarkConnectionDto,
  LarkConnectionKind,
  RuntimeEventDraft,
  StartThreadInput,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import { toolCallConfirmationOf } from "@suduo/client-contracts";
import type { ChangeProposalDto, CreateChangeProposalRequest, DecideChangeProposalRequest, ExternalItemDto, ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import { changeProposalStatus } from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { ApprovalService } from "../src/application/approval-service.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { LarkBoardService } from "../src/application/lark/lark-board-service.js";
import { LarkChangeExecutor, LarkWriteUnconfirmedError } from "../src/application/lark/lark-change-executor.js";
import { LarkCommentService } from "../src/application/lark/lark-comment-service.js";
import { LarkComments } from "../src/infrastructure/lark/lark-comments.js";
import { ChangeProposalService } from "../src/application/lark/change-proposal-service.js";
import { RequirementsV2Service } from "../src/application/requirements-v2-service.js";
import { messagesFor } from "../src/i18n/messages/index.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { SessionService } from "../src/application/session-service.js";
import { delegateChildDropsTool, reviewerDropsTool, sessionToolNames, sessionToolSpecs, suDuoToolRisk, trialDropsTool } from "../src/application/session-tools/catalog.js";
import { formatTargetCode } from "../src/application/session-tools/format.js";
import { LarkTools } from "../src/application/session-tools/lark-tools.js";
import { ChangeProposalTools } from "../src/application/session-tools/change-proposal-tools.js";
import { RequirementTools } from "../src/application/session-tools/requirement-tools.js";
import { SessionContextService } from "../src/application/session-tools/session-context.js";
import { SessionToolService } from "../src/application/session-tools/session-tool-service.js";
import { suDuoToolGateOf, ToolConsentService } from "../src/application/session-tools/tool-consent.js";
import { toolCardExtras } from "../src/infrastructure/mcp/tool-gate.js";
import { SessionListService } from "../src/application/session-list-service.js";
import { MyWorkbenchService } from "../src/application/my-workbench-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ExternalSessionRefRepository } from "../src/infrastructure/db/repositories/external-session-ref-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { RoomTaskSessionRepository } from "../src/infrastructure/db/repositories/room-task-session-repository.js";
import { SessionListRepository } from "../src/infrastructure/db/repositories/session-list-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { WorkspaceMappingRepository } from "../src/infrastructure/db/repositories/workspace-mapping-repository.js";
import { LarkBitable } from "../src/infrastructure/lark/lark-bitable.js";
import { LarkClient, type LarkTokenSource } from "../src/infrastructure/lark/lark-client.js";
import { LarkApiError } from "../src/infrastructure/lark/lark-errors.js";
import { appendText, appendToRaw, LARK_FIELD_TYPES, parseLarkWrite, rawText } from "../src/infrastructure/lark/lark-values.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import type { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";
import { FakeLark, type FakeTable } from "./helpers/fake-lark.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * 需求看板接入 Lark X4（会话）：从 Lark 行开会话（登录 / 没登录 R27 / 旧表）、外部条目需求卡与线程重建、toolContext 的查找顺序、
 * 需求工具在 Lark 行上、suduo_lark_* 工具（读、写、取值转换、追加、不在表里、没登录不出卡、按表串行与写冲突重试、写入记录带 Lark 账号）、
 * 确认卡预览、删除不受完全同意覆盖、试做不挂写工具、会话列表 / 我的工作 / 试做标签用 LK-n。全部对着本地假 Lark，从不访问真实的 Lark。
 */

const BASE = "bascnBase1";
const TABLE = "tblReq";
const OLD_TABLE = "tblOld";
const PROJECT = "proj-1";
const USER = { id: "user-1", displayName: "小苏" };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const STATUS_OPTIONS = [
  { id: "opt1", name: "待办", color: 0 },
  { id: "opt2", name: "开发中", color: 5 },
  { id: "opt3", name: "测试中", color: 9 },
];

function reqTable(): FakeTable {
  return {
    table_id: TABLE,
    name: "需求",
    fields: [
      { field_id: "fldTitle", field_name: "需求名", type: LARK_FIELD_TYPES.text, ui_type: "Text", is_primary: true, property: null },
      { field_id: "fldStatus", field_name: "状态", type: LARK_FIELD_TYPES.singleSelect, ui_type: "SingleSelect", property: { options: STATUS_OPTIONS } },
      { field_id: "fldPri", field_name: "优先级", type: LARK_FIELD_TYPES.singleSelect, ui_type: "SingleSelect", property: { options: [{ id: "p1", name: "P1", color: 2 }] } },
      { field_id: "fldOwner", field_name: "负责人", type: LARK_FIELD_TYPES.user, ui_type: "User", property: null },
      { field_id: "fldModule", field_name: "模块", type: LARK_FIELD_TYPES.multiSelect, ui_type: "MultiSelect", property: { options: [{ id: "m1", name: "账号", color: 4 }, { id: "m2", name: "订单", color: 3 }] } },
      { field_id: "fldProgress", field_name: "进展", type: LARK_FIELD_TYPES.text, ui_type: "Text", property: null },
      { field_id: "fldDoc", field_name: "需求文档", type: LARK_FIELD_TYPES.url, ui_type: "Url", property: null },
      { field_id: "fldDue", field_name: "截止", type: LARK_FIELD_TYPES.dateTime, ui_type: "DateTime", property: null },
    ],
    views: [{ view_id: "vewAll", view_name: "全部", view_type: "grid" }],
    records: [
      {
        record_id: "rec1",
        fields: {
          需求名: [{ type: "text", text: "注册流程简化" }],
          状态: "开发中",
          优先级: "P1",
          负责人: [{ id: "ou_li", name: "小李" }],
          模块: ["账号"],
          进展: [{ type: "text", text: "10/16 完成手机号登录改造" }],
          需求文档: { link: "https://acme.larksuite.com/docx/doxcnPrd", text: "需求文档" },
        },
      },
      { record_id: "rec2", fields: { 需求名: [{ type: "text", text: "订单导出" }], 状态: "待办", 模块: ["订单"] } },
    ],
  };
}

function oldTable(): FakeTable {
  return {
    table_id: OLD_TABLE,
    name: "旧需求表",
    fields: [
      { field_id: "fldName", field_name: "名称", type: LARK_FIELD_TYPES.text, ui_type: "Text", is_primary: true, property: null },
      { field_id: "fldNote", field_name: "备注", type: LARK_FIELD_TYPES.text, ui_type: "Text", property: null },
    ],
    views: [],
    records: [{ record_id: "recOld", fields: { 名称: "旧表里的一行", 备注: "以前的说明" } }],
  };
}

function boardConfig(): ProjectExternalBoardDto {
  return {
    id: "board-1",
    projectId: PROJECT,
    source: "lark",
    site: "lark",
    baseToken: BASE,
    tableId: TABLE,
    viewId: null,
    url: `https://acme.larksuite.com/base/${BASE}?table=${TABLE}`,
    tableName: "需求",
    fieldMapping: {
      title: "fldTitle",
      column: "fldStatus",
      priority: "fldPri",
      assignee: "fldOwner",
      tags: ["fldModule"],
      links: ["fldDoc"],
      sections: ["fldProgress"],
    },
    createdBy: USER,
    updatedBy: USER,
    createdAt: "2026-10-17T00:00:00.000Z",
    updatedAt: "2026-10-17T00:00:00.000Z",
  };
}

function itemOf(patch: Partial<ExternalItemDto>): ExternalItemDto {
  return {
    id: "item-1",
    projectId: PROJECT,
    source: "lark",
    site: "lark",
    baseToken: BASE,
    tableId: TABLE,
    recordId: "rec1",
    url: "https://acme.larksuite.com/record/rec1",
    titleSnapshot: "注册流程简化",
    number: 12,
    createdBy: USER,
    createdAt: "2026-10-17T00:00:00.000Z",
    updatedAt: "2026-10-17T00:00:00.000Z",
    ...patch,
  };
}

class FakeRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  readonly threadStarts: StartThreadInput[] = [];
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
}

function connectionOf(kind: LarkConnectionKind): LarkConnectionDto {
  const signedIn = kind === "signed_in";
  return {
    kind,
    app: kind === "no_app" ? null : { site: "lark", appId: "cli_x", appIdMasked: "cli_••", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_x" },
    user: signedIn ? { name: "小苏", avatarUrl: null, openId: "ou_me", tenantKey: "t1" } : null,
    authorizedAt: null,
    accessExpiresAt: null,
    refreshExpiresAt: null,
    grantedScopes: [],
    missingScopes: [],
    reason: null,
    reloginSince: null,
    pendingLogin: null,
    proxyNote: null,
    saveFailed: false,
  };
}

async function harness(options: { kind?: LarkConnectionKind; items?: ExternalItemDto[]; board?: ProjectExternalBoardDto | null } = {}) {
  const fake = await new FakeLark().start();
  cleanups.push(() => fake.close());
  fake.bases.set(BASE, { name: "迭代计划", tables: [reqTable(), oldTable()] });
  const token = fake.issue().access_token;
  let kind: LarkConnectionKind = options.kind ?? "signed_in";
  // 与 LarkAuth 一致：没登录 / 需要重新登录时拿不到令牌。
  const tokens: LarkTokenSource = {
    accessToken: async () => {
      if (kind === "signed_in") return token;
      throw new LarkApiError(kind === "needs_relogin" ? "needs_relogin" : kind === "no_app" ? "not_configured" : "not_logged_in", kind);
    },
    recoverAccessToken: async () => token,
    openBaseUrl: () => fake.base,
  };
  const bitable = new LarkBitable(new LarkClient({ tokens, fetch, sleep: async () => undefined }));
  const connection = () => connectionOf(kind);
  const items = [...(options.items ?? [])];
  const proposals = new Map<string, ChangeProposalDto>();
  let nextNumber = 20;
  const remote = {
    getProject: vi.fn(async (id: string) => ({ id, name: "商城" })),
    getProjectAiRules: vi.fn(async () => ({ version: 0, content: "" })),
    getExternalBoard: vi.fn(async () => ({ board: options.board === undefined ? boardConfig() : options.board })),
    listExternalItems: vi.fn(async (_projectId: string, query: { baseToken?: string; tableId?: string } = {}) => ({
      items: items.filter((item) => (query.baseToken === undefined || item.baseToken === query.baseToken) && (query.tableId === undefined || item.tableId === query.tableId)),
    })),
    updateExternalItemTitle: vi.fn(async (id: string, title: string) => ({ ...items.find((item) => item.id === id)!, titleSnapshot: title })),
    ensureExternalItem: vi.fn(async (_projectId: string, input: { baseToken: string; tableId: string; recordId: string; title: string; url: string; site: "lark" | "feishu" }) => {
      const existing = items.find((item) => item.baseToken === input.baseToken && item.tableId === input.tableId && item.recordId === input.recordId);
      if (existing !== undefined) return existing;
      const created = itemOf({ id: `item-${String(nextNumber)}`, number: nextNumber, baseToken: input.baseToken, tableId: input.tableId, recordId: input.recordId, titleSnapshot: input.title, url: input.url, site: input.site });
      nextNumber += 1;
      items.push(created);
      return created;
    }),
    recordExternalWrite: vi.fn<(id: string, input: unknown) => Promise<unknown>>(async () => ({})),
    listAttachments: vi.fn(async () => ({ items: [] })),
    listSharedItems: vi.fn(async () => ({ items: [] })),
    createExternalItemRoom: vi.fn(async (externalItemId: string, input: { name?: string; memberIds?: string[] }) => ({ id: "room-x", kind: "external", externalItemId, ...input })),
    // 改动提案（X6）：云端存提案与决定（推出的状态同契约）。
    createChangeProposal: vi.fn(async (runId: string, input: CreateChangeProposalRequest) => {
      const proposal: ChangeProposalDto = {
        id: `proposal-${String(proposals.size + 1)}`,
        roomId: "room-1",
        runId,
        replyMessageId: null,
        externalItemId: "item-1",
        agent: { id: "agent-1", kind: "codex", owner: USER, deviceName: "Mac", label: "x" },
        operation: input.operation,
        recordId: input.operation === "create" ? null : (input.recordId ?? null),
        title: input.title ?? "",
        fields: input.fields,
        validated: input.validated,
        createdAt: "2026-10-17T00:00:00.000Z",
        status: "pending",
        decisions: [],
      };
      proposals.set(proposal.id, proposal);
      return proposal;
    }),
    getChangeProposal: vi.fn(async (id: string) => {
      const proposal = proposals.get(id);
      if (proposal === undefined) throw new Error("missing proposal");
      return proposal;
    }),
    decideChangeProposal: vi.fn(async (id: string, input: DecideChangeProposalRequest) => {
      const proposal = proposals.get(id)!;
      const decisions = [
        ...proposal.decisions,
        { id: `d-${String(proposal.decisions.length + 1)}`, proposalId: id, decision: input.decision, decidedBy: USER, larkUser: input.larkUser ?? null, result: input.result ?? null, createdAt: "2026-10-17T00:00:00.000Z" },
      ];
      const next = { ...proposal, decisions, status: changeProposalStatus(decisions) };
      proposals.set(id, next);
      return next;
    }),
    getRoom: vi.fn(async (roomId: string) => ({
      id: roomId,
      projectId: PROJECT,
      kind: "external",
      name: "注册流程简化 讨论",
      requirement: null,
      externalItem: { id: "item-1", number: 12, title: "注册流程简化", url: "https://acme.larksuite.com/record/rec1", source: "lark", site: "lark", baseToken: BASE, tableId: TABLE, recordId: "rec1" },
    })),
  };
  const board = new LarkBoardService({ bitable, remote, appSite: () => "lark", larkUserKey: () => "ou_me" });
  const executor = new LarkChangeExecutor({ bitable, currentUser: () => connection().user, sleep: async () => undefined });
  // 写成之后（X7 复核 M3）：与 server-application 一致，丢掉这个项目的看板缓存；这里另记一笔供断言。
  const afterWrite = vi.fn((projectId: string) => board.dropCache(projectId));
  const comments = new LarkCommentService({
    comments: new LarkComments(new LarkClient({ tokens, fetch, sleep: async () => undefined })),
    views: (baseToken, tableId) => bitable.views(baseToken, tableId),
    remote,
    appSite: () => "lark",
    currentUser: () => connection().user,
  });
  const larkTools = new LarkTools({ bitable, board, executor, connection, remote, afterWrite, comments });

  const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-lark-session-")));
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
  const externalRefs = new ExternalSessionRefRepository(database);
  const roomTasks = new RoomTaskSessionRepository(database);
  const mappings = new WorkspaceMappingRepository(database);
  const ledger = new EventLedger(database, events, approvals, { publish: () => undefined });
  const project = projects.create({ name: "商城", rootPath: root, rootPathKey: root });
  const context = new SessionContextService({ sessions, projects, projectRefs, refs, remote: remote as never, roomTasks, externalRefs });
  context.setLark({
    boardOf: (id) => larkTools.config(id),
    record: (id, recordId, location) => board.record(id, recordId, location),
    who: () => connection().user?.name ?? null,
    // 与 server-application 一致：读不到这一行时需求卡用锚点记下的链接（R27）。
    anchorUrl: (id, target) => remote.listExternalItems(id, { baseToken: target.baseToken, tableId: target.tableId }).then((response) => response.items.find((item) => item.id === target.externalItemId)?.url ?? null),
  });
  const runtime = new FakeRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const supervisor = new RuntimeSupervisor(registry);
  const sessionService = new SessionService(database, projects, sessions, threads, supervisor, undefined, undefined, refs, undefined, null, projectRefs, externalRefs);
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
  requirementsV2.setLark({ record: (id, recordId, location) => board.record(id, recordId, location), appSite: () => "lark", externalRefs });
  mappings.save({ remoteProjectId: PROJECT, localProjectId: project.id, serverOrigin: "https://requirements.fixture" });
  const grants = new Map<string, string[]>();
  const consent = new ToolConsentService({
    grantFor: (sessionId) => (grants.has(sessionId) ? { sessionId, toolNames: grants.get(sessionId)!, toolTimeoutSec: 600 } : null),
    approvals,
  });
  const proposalTools = new ChangeProposalTools({ lark: larkTools, executor, remote });
  const changeProposals = new ChangeProposalService({ remote: remote as never, board: (id) => larkTools.config(id), executor, connection, afterWrite });
  const tools = new SessionToolService({
    runtimes: registry,
    threads,
    approvals,
    ledger,
    context,
    sessions,
    tools: new RequirementTools(remote as never),
    larkTools,
    proposalTools,
    consent,
    log: () => undefined,
    mcpDraftAfterMs: 5_000,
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
  return {
    fake,
    remote,
    afterWrite,
    items,
    proposals,
    changeProposals,
    bitable,
    connection,
    board,
    larkTools,
    executor,
    database,
    project,
    sessions,
    threads,
    approvals,
    approvalService,
    externalRefs,
    projectRefs,
    roomTasks,
    context,
    requirementsV2,
    runtime,
    tools,
    consent,
    grants,
    text,
    call,
    pendingCard,
    root,
    setKind: (next: LarkConnectionKind) => (kind = next),
    table: () => fake.bases.get(BASE)!.tables.find((table) => table.table_id === TABLE)!,
  };
}

describe("取值转换（写，lark-values）", () => {
  const field = (type: number, options: string[] = []) => ({ name: "f", type, options: options.map((name, index) => ({ id: String(index), name, color: index })) });

  it("文本、数字、单选（按选项名，大小写宽松）、多选、日期（ISO 或毫秒）、复选框、超链接、null 清空", () => {
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.text), "你好")).toEqual({ ok: true, intent: { kind: "set", value: "你好", text: "你好" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.number), "3.5")).toEqual({ ok: true, intent: { kind: "set", value: 3.5, text: "3.5" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.singleSelect, ["开发中", "Done"]), " done ")).toEqual({ ok: true, intent: { kind: "set", value: "Done", text: "Done" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.multiSelect, ["账号", "订单"]), ["订单", "账号", "订单"])).toEqual({ ok: true, intent: { kind: "set", value: ["订单", "账号"], text: "订单, 账号" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.multiSelect, ["账号", "订单"]), "账号，订单")).toMatchObject({ ok: true, intent: { value: ["账号", "订单"] } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.dateTime), "2026-10-17")).toEqual({ ok: true, intent: { kind: "set", value: Date.parse("2026-10-17"), text: "2026-10-17T00:00:00.000Z" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.dateTime), 1_700_000_000_000)).toMatchObject({ ok: true, intent: { value: 1_700_000_000_000 } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.checkbox), "true")).toMatchObject({ ok: true, intent: { value: true, text: "true" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.url), "https://a.test/x")).toMatchObject({ ok: true, intent: { value: { text: "https://a.test/x", link: "https://a.test/x" } } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.url), { link: "https://a.test", text: "文档" })).toMatchObject({ ok: true, intent: { value: { text: "文档", link: "https://a.test" } } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.text), null)).toEqual({ ok: true, intent: { kind: "set", value: null, text: "" } });
  });

  it("追加只用于文字字段、新建不能追加；取值不对与不支持的类型说明原因", () => {
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.text), { append: "补一句" })).toEqual({ ok: true, intent: { kind: "append", text: "补一句" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.number), { append: "x" })).toEqual({ ok: false, problem: { kind: "invalid", expected: "appendTextOnly" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.text), { append: "x" }, { create: true })).toEqual({ ok: false, problem: { kind: "invalid", expected: "createNoAppend" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.text), { append: "" })).toEqual({ ok: false, problem: { kind: "invalid", expected: "appendString" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.number), "abc")).toEqual({ ok: false, problem: { kind: "invalid", expected: "number" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.singleSelect, ["A"]), "B")).toEqual({ ok: false, problem: { kind: "unknownOption", value: "B" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.dateTime), "明天")).toEqual({ ok: false, problem: { kind: "invalid", expected: "date" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.checkbox), "yes")).toEqual({ ok: false, problem: { kind: "invalid", expected: "checkbox" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.url), "ftp://x")).toEqual({ ok: false, problem: { kind: "invalid", expected: "url" } });
    expect(parseLarkWrite(field(LARK_FIELD_TYPES.user), "小李")).toEqual({ ok: false, problem: { kind: "unsupported", type: LARK_FIELD_TYPES.user } });
    expect(appendText("第一行", "第二行")).toBe("第一行\n第二行");
    expect(appendText(null, "只有它")).toBe("只有它");
  });
});

describe("LarkChangeExecutor：预览、执行、按表串行与写冲突重试", () => {
  it("预览读当前值（追加显示整段与追加的那段、以谁的身份）；行不在表里、字段不存在、取值不对返回 problem", async () => {
    const { executor } = await harness();
    const change = { operation: "update" as const, baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 状态: "测试中", 进展: { append: "10/17 接入验证码" } } };
    const preview = await executor.preview(change, { code: "LK-12" });
    expect(preview).toEqual({
      ok: true,
      preview: {
        operation: "update",
        record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" },
        fields: [
          { name: "状态", current: "开发中", next: "测试中" },
          { name: "进展", current: "10/16 完成手机号登录改造", next: "10/16 完成手机号登录改造\n10/17 接入验证码", appended: "10/17 接入验证码" },
        ],
        identity: { name: "小苏" },
      },
    });
    expect(await executor.preview({ ...change, recordId: "recNope" })).toEqual({ ok: false, problem: { kind: "record_not_found", recordId: "recNope" } });
    expect(await executor.preview({ ...change, fields: { 不存在: "x" } })).toMatchObject({ ok: false, problem: { kind: "unknown_field", name: "不存在" } });
    expect(await executor.preview({ ...change, fields: { 状态: "上线" } })).toMatchObject({ ok: false, problem: { kind: "value", name: "状态", problem: { kind: "unknownOption", value: "上线" } } });
  });

  it("5 秒内读不到当前值：照样出预览，写明「读不到当前值」（timeout）", async () => {
    const { executor, fake } = await harness();
    fake.on(`POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/batch_get`, () => new Promise((resolve) => setTimeout(() => resolve({ json: { code: 0, data: { records: [] } } }), 300)));
    const preview = await executor.preview({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 状态: "测试中" } }, { timeoutMs: 50 });
    expect(preview).toMatchObject({ ok: true, preview: { previewError: "timeout", fields: [{ name: "状态", current: null, next: "测试中" }] } });
  });

  it("执行：追加在执行时读当前值；新建回新行；删除；同一张表的写一个一个来；写冲突间隔重试最多 3 次", async () => {
    const { executor, fake, table } = await harness();
    fake.writeDelayMs = 30;
    const [first, second] = await Promise.all([
      executor.apply({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 进展: { append: "A" } } }),
      executor.apply({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 进展: { append: "B" } } }),
    ]);
    expect(fake.maxConcurrentWrites).toBe(1);
    expect(first.fields).toEqual([{ name: "进展", value: "10/16 完成手机号登录改造\nA", appended: "A" }]);
    expect(second.fields).toEqual([{ name: "进展", value: "10/16 完成手机号登录改造\nA\nB", appended: "B" }]);
    expect(second.identity).toMatchObject({ name: "小苏", openId: "ou_me" });
    fake.writeDelayMs = 0;
    fake.writeConflicts = 3;
    const created = await executor.apply({ operation: "create", baseToken: BASE, tableId: TABLE, recordId: null, fields: { 需求名: "新需求", 状态: "待办", 截止: "2026-10-20" } });
    expect(created).toMatchObject({ operation: "create", title: "新需求" });
    expect(table().records.find((record) => record.record_id === created.recordId)?.fields).toEqual({ 需求名: "新需求", 状态: "待办", 截止: Date.parse("2026-10-20") });
    fake.writeConflicts = 4;
    await expect(executor.apply({ operation: "delete", baseToken: BASE, tableId: TABLE, recordId: "rec2", fields: {} })).rejects.toMatchObject({ code: 1254291 });
    const deleted = await executor.apply({ operation: "delete", baseToken: BASE, tableId: TABLE, recordId: "rec2", fields: {} });
    expect(deleted).toMatchObject({ operation: "delete", recordId: "rec2", title: "订单导出", fields: [] });
    expect(table().records.some((record) => record.record_id === "rec2")).toBe(false);
  });
});

describe("从 Lark 行开会话（需求 4.5、R27；技术设计 4.2）", () => {
  it("已登录：建立 / 合并锚点（LK-n），需求卡有位置、分列、优先级、负责人、标签、分段与链接，挂 Lark 工具、不挂发评论；会话记下外部条目", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    expect(h.remote.ensureExternalItem).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ source: "lark", site: "lark", baseToken: BASE, tableId: TABLE, recordId: "rec1", title: "注册流程简化", url: "https://example.larksuite.com/record/rec1" }));
    expect(session.title).toBe("注册流程简化");
    const ref = h.externalRefs.getBySessionId(session.id)!;
    expect(ref).toMatchObject({ remoteProjectId: PROJECT, externalItemNumber: 20, titleSnapshot: "注册流程简化", site: "lark", baseToken: BASE, tableId: TABLE, recordId: "rec1" });
    // 同时记了所属项目：项目会话的那些路径照常认得它。
    expect(h.projectRefs.getBySessionId(session.id)?.remoteProjectId).toBe(PROJECT);
    const start = h.runtime.threadStarts.at(-1)!;
    const card = start.developerInstructions ?? "";
    expect(card).toContain("# SuDuo 需求会话（Lark）");
    expect(card).toContain("你在处理 Lark 看板上的一行 LK-20「注册流程简化」（开发中 · 优先级 P1 · 负责人 小李）。");
    expect(card).toContain(`位置：Lark 国际版 多维表格 base ${BASE} · 表 ${TABLE} · 行 rec1。`);
    expect(card).toContain("suduo_lark_* 工具不给 record_id 时就是当前这一行。");
    expect(card).toContain("以 小苏 的 Lark 身份读到");
    expect(card).toContain("标签：账号");
    expect(card).toContain("进展：10/16 完成手机号登录改造");
    expect(card).toContain("- 需求文档：需求文档 https://acme.larksuite.com/docx/doxcnPrd");
    const tools = (start.dynamicTools ?? []).map((tool) => tool.name);
    expect(tools).toEqual(sessionToolNames("external"));
    expect(tools).toContain("suduo_lark_record_delete");
    expect(tools).not.toContain("suduo_comment_submit");
    // 交接包随 X5 挂上（挂在这一行的外部条目上）。
    expect(tools).toContain("suduo_handoff_submit");
    expect(tools).toContain("suduo_handoff_read");
    // toolContext：外部条目会话在项目会话之前认出来。
    expect(h.context.toolContext(session.id)).toMatchObject({ remoteProjectId: PROJECT, requirement: null, external: { externalItemId: "item-20", number: 20, recordId: "rec1" } });
    expect(h.context.describe(session.id)).toMatchObject({ kind: "external", externalItem: { number: 20, title: "注册流程简化", recordId: "rec1" } });
  });

  it("没登录 Lark 也能开（R27）：需求卡只有标题与链接，说明读不到的原因；锚点的标题快照不被空标题覆盖", async () => {
    const h = await harness({ kind: "signed_out", items: [itemOf({})] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    expect(h.remote.ensureExternalItem).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ recordId: "rec1", title: "", url: "https://acme.larksuite.com/record/rec1" }));
    expect(session.title).toBe("注册流程简化");
    const card = h.runtime.threadStarts.at(-1)!.developerInstructions ?? "";
    expect(card).toContain("LK-12「注册流程简化」");
    expect(card).toContain("在 Lark 打开：https://acme.larksuite.com/record/rec1");
    expect(card).toContain("读不到 Lark 这一行的内容（");
    expect(card).not.toContain("<需求证据>");
    // 工具照样挂上（与登录状态无关，K13）。
    expect((h.runtime.threadStarts.at(-1)!.dynamicTools ?? []).map((tool) => tool.name)).toContain("suduo_lark_record_update");
  });

  it("换表前旧表的行：按它自己的 base / table 读，按 Lark 原字段名列出，注明来自之前接的表", async () => {
    const h = await harness({ items: [itemOf({ id: "item-old", number: 3, tableId: OLD_TABLE, recordId: "recOld", titleSnapshot: "旧表里的一行", url: "https://acme.larksuite.com/record/recOld" })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "recOld", "zh-CN", {}, { baseToken: BASE, tableId: OLD_TABLE });
    expect(h.externalRefs.getBySessionId(session.id)).toMatchObject({ externalItemId: "item-old", externalItemNumber: 3, tableId: OLD_TABLE, recordId: "recOld" });
    const card = h.runtime.threadStarts.at(-1)!.developerInstructions ?? "";
    expect(card).toContain("LK-3「旧表里的一行」");
    expect(card).toContain("这一行来自之前接的表");
    expect(card).toContain("备注：以前的说明");
  });

  it("线程重建按外部条目重新组装需求卡（不走需求的 rebuildSetup）；英文会话的卡是英文", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "en", {});
    const rebuilt = await h.context.rebuildSetup(session.id);
    expect(rebuilt?.developerInstructions).toContain("# SuDuo requirement session (Lark)");
    expect(rebuilt?.developerInstructions).toContain("You're working on a row of the Lark board: LK-20");
    expect(rebuilt?.dynamicTools.map((tool) => tool.name)).toEqual(sessionToolNames("external"));
    h.setKind("needs_relogin");
    const minimal = await h.context.rebuildSetup(session.id);
    expect(minimal?.developerInstructions).toContain("Couldn't read this Lark row");
  });

  it("接着做 / 委派仍挂这一行；需求会话、项目会话在有 Lark 看板时挂 Lark 工具，没接看板时不挂", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const continued = await h.requirementsV2.continueSession(session.id, "zh-CN", {});
    expect(h.externalRefs.getBySessionId(continued.id)).toMatchObject({ externalItemId: "item-20", recordId: "rec1" });
    expect(h.sessions.getById(continued.id)?.relation).toBe("continue");
    expect(h.remote.ensureExternalItem).toHaveBeenCalledTimes(1);
    const project = await h.requirementsV2.createProjectSession(PROJECT, "zh-CN", {});
    const projectTools = (h.runtime.threadStarts.at(-1)!.dynamicTools ?? []).map((tool) => tool.name);
    expect(projectTools).toEqual(expect.arrayContaining(["suduo_lark_record_get", "suduo_lark_record_update", "suduo_lark_record_delete"]));
    expect(h.context.toolContext(project.id)?.external).toBeUndefined();
    const none = await harness({ board: null });
    await none.requirementsV2.createProjectSession(PROJECT, "zh-CN", {});
    expect((none.runtime.threadStarts.at(-1)!.dynamicTools ?? []).some((tool) => tool.name.startsWith("suduo_lark_"))).toBe(false);
  });

  it("工具清单：并行试做不挂 Lark 的写与删，委派的子会话保留，评审会话不挂写", () => {
    const names = sessionToolSpecs("project", "zh-CN", { lark: true }).map((tool) => tool.name);
    const kept = (drop: (name: string) => boolean) => names.filter((name) => !drop(name));
    expect(kept(trialDropsTool)).not.toEqual(expect.arrayContaining(["suduo_lark_record_update"]));
    expect(kept(trialDropsTool).filter((name) => name.startsWith("suduo_lark_"))).toEqual([
      "suduo_lark_record_get",
      "suduo_lark_record_search",
      "suduo_lark_fields",
      "suduo_lark_doc_read",
      "suduo_lark_comment_list",
    ]);
    expect(kept(delegateChildDropsTool)).toEqual(
      expect.arrayContaining(["suduo_lark_record_update", "suduo_lark_record_create", "suduo_lark_record_delete", "suduo_lark_comment_create"]),
    );
    expect(kept(reviewerDropsTool).some((name) => name === "suduo_lark_record_delete")).toBe(false);
  });
});

describe("会话里的 Lark 工具（需求 4.6、R10、R16、R17；技术设计 K10、K11、K13、K22）", () => {
  it("读：缺省当前行（以谁的身份、短代号、字段与角色、在 Lark 打开）；按关键字与字段值找；字段清单；给了不在表里的行说明", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const got = h.text(await h.call(session.id, "lark_record_get", {}));
    expect(got).toContain("# LK-12「注册流程简化」");
    expect(got).toContain("以 小苏 的 Lark 身份读到");
    expect(got).toContain("- 状态（看板分列）：开发中");
    expect(got).toContain("在 Lark 打开：https://example.larksuite.com/record/rec1");
    const search = h.text(await h.call(session.id, "lark_record_search", { field_equals: { 模块: "订单" } }));
    expect(search).toContain("找到 1 行");
    expect(search).toContain("- rec2 · 订单导出 · 待办");
    expect(h.text(await h.call(session.id, "lark_record_search", { query: "注册" }))).toContain("- rec1 · 注册流程简化");
    const fields = h.text(await h.call(session.id, "lark_fields", {}));
    expect(fields).toContain("- 状态 · 单选 · 看板分列 · 选项：待办, 开发中, 测试中");
    expect(fields).toContain("- 负责人 · 人员 · 负责人 · 不能用工具写");
    const missing = await h.call(session.id, "lark_record_get", { record_id: "recNope" });
    expect(missing.isError).toBe(true);
    expect(h.text(missing)).toContain("行 recNope 不在本项目接入的 Lark 表里");
  });

  it("读文档：docx 直接给正文；知识库链接换成文档；太长的存到 LK-n 文件夹的 materials；不是 Lark 文档的说明", async () => {
    const h = await harness({ items: [itemOf({})] });
    h.fake.docs.set("doxcnPrd", { title: "注册流程 PRD", content: "第一节\n第二节" });
    h.fake.docs.set("doxcnLong", { title: "长文档", content: "长".repeat(9_000) });
    h.fake.wikiNodes.set("wikcnPrd", { obj_type: "docx", obj_token: "doxcnPrd", title: "注册流程 PRD（知识库）" });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const doc = h.text(await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/docx/doxcnPrd" }));
    expect(doc).toContain("# 注册流程 PRD");
    expect(doc).toContain("第一节\n第二节");
    expect(h.text(await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/wiki/wikcnPrd" }))).toContain("# 注册流程 PRD（知识库）");
    const long = h.text(await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/docx/doxcnLong" }));
    const path = /已存到 (\S+)（/u.exec(long)?.[1];
    expect(path).toBe(join(".suduo", "requirements", "LK-12-注册流程简化", "materials", "lark-doc-doxcnLong.md"));
    expect(readFileSync(join(h.root, path!), "utf8")).toHaveLength(9_000);
    expect(h.text(await h.call(session.id, "lark_doc_read", { url: "https://www.figma.com/file/x" }))).toContain("这不是 Lark 文档的链接");
  });

  it("没登录：读写工具都说明「需要登录」，写工具不出确认卡（K22）；登录后接着用", async () => {
    const h = await harness({ kind: "signed_out" });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const write = await h.call(session.id, "lark_record_update", { fields: { 状态: "测试中" } });
    expect(write.isError).toBe(true);
    expect(h.text(write)).toContain("需要先在 SuDuo 里登录 Lark");
    expect(h.approvals.listBySession(session.id)).toHaveLength(0);
    expect(h.text(await h.call(session.id, "lark_record_get", {}))).toContain("需要先在 SuDuo 里登录 Lark");
    expect(await h.tools.cardExtras(session.id, "lark_record_update", { fields: { 状态: "测试中" } })).toEqual({ skip: true });
    h.setKind("no_app");
    expect(h.text(await h.call(session.id, "lark_fields", {}))).toContain("需要先在 SuDuo 里设置 Lark");
    h.setKind("signed_in");
    expect(h.text(await h.call(session.id, "lark_fields", {}))).toContain("表「需求」的 8 个字段");
  });

  it("兜底确认：卡上带预览与以谁的身份；同意后以本人身份写入并记写入记录（Lark 账号、会话）；拒绝不写", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const pending = h.call(session.id, "lark_record_update", { fields: { 状态: "测试中", 进展: { append: "10/17 接入验证码" } } });
    const card = await h.pendingCard(session.id);
    const confirmation = toolCallConfirmationOf(card.requestPayload)!;
    expect(confirmation).toMatchObject({
      tool: "lark_record_update",
      channel: "fallback",
      larkChange: {
        operation: "update",
        record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" },
        identity: { name: "小苏" },
        fields: [
          { name: "状态", current: "开发中", next: "测试中" },
          { name: "进展", appended: "10/17 接入验证码" },
        ],
      },
    });
    await h.approvalService.decide(card.id, { decision: "accept" });
    const result = await pending;
    expect(h.text(result)).toContain("已以 小苏 的 Lark 身份改了 LK-12「注册流程简化」");
    expect(h.table().records.find((record) => record.record_id === "rec1")?.fields["状态"]).toBe("测试中");
    await vi.waitFor(() => expect(h.remote.recordExternalWrite).toHaveBeenCalled());
    expect(h.remote.recordExternalWrite).toHaveBeenCalledWith("item-1", {
      operation: "update",
      recordId: "rec1",
      fields: [
        { name: "状态", value: "测试中" },
        // 追加只记追加的那段（X4 复核）：写入记录不存整段新值。
        { name: "进展", value: "+ 10/17 接入验证码" },
      ],
      larkUser: { openId: "ou_me", name: "小苏" },
      origin: { kind: "session", ref: session.id },
    });
    // 拒绝：不写，回 Agent「没有同意」。
    const declined = h.call(session.id, "lark_record_update", { fields: { 状态: "待办" } });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "decline" });
    expect(h.text(await declined)).toContain("用户没有同意这次写入 Lark");
    expect(h.table().records.find((record) => record.record_id === "rec1")?.fields["状态"]).toBe("测试中");
  });

  it("写别的行（不是会话自己的）：先合并出锚点再记写入记录；行不在表里、字段不对直接说明，不出卡", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createProjectSession(PROJECT, "zh-CN", {});
    const pending = h.call(session.id, "lark_record_update", { record_id: "rec2", fields: { 状态: "开发中" } });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "accept" });
    expect((await pending).isError).toBe(false);
    await vi.waitFor(() => expect(h.remote.recordExternalWrite).toHaveBeenCalled());
    expect(h.remote.ensureExternalItem).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ recordId: "rec2", title: "订单导出" }));
    expect((h.remote.recordExternalWrite.mock.calls[0] as unknown[])[0]).toBe("item-20");
    // 刚建的锚点下一张卡就用上（写入后清掉锚点清单缓存）。
    expect(await h.tools.cardExtras(session.id, "lark_record_update", { record_id: "rec2", fields: { 状态: "待办" } })).toMatchObject({ larkChange: { record: { recordId: "rec2", code: "LK-20" } } });
    const before = h.approvals.listBySession(session.id).length;
    expect(h.text(await h.call(session.id, "lark_record_update", { record_id: "recNope", fields: { 状态: "待办" } }))).toContain("行 recNope 不在本项目接入的 Lark 表里");
    expect(h.text(await h.call(session.id, "lark_record_update", { record_id: "rec2", fields: { 优先级: "P9" } }))).toContain("没有选项「P9」");
    expect(h.text(await h.call(session.id, "lark_record_update", { record_id: "rec2", fields: { 负责人: "小李" } }))).toContain("一期不支持写入");
    expect(h.text(await h.call(session.id, "lark_record_update", { fields: { 状态: "待办" } }))).toContain("请在参数 record_id 里给出行 id");
    expect(h.approvals.listBySession(session.id)).toHaveLength(before);
  });

  it("删除每次都问（K11）：完全同意也不覆盖、卡上没有「完全同意」；改字段在完全同意后直接执行", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    // 第一张改字段的卡点「完全同意」。
    const first = h.call(session.id, "lark_record_update", { fields: { 状态: "测试中" } });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "acceptForSession" });
    expect((await first).isError).toBe(false);
    expect(h.consent.hasFullConsent(session.id)).toBe(true);
    // 之后改字段不再问。
    const before = h.approvals.listBySession(session.id).length;
    expect((await h.call(session.id, "lark_record_update", { fields: { 状态: "待办" } })).isError).toBe(false);
    expect(h.approvals.listBySession(session.id)).toHaveLength(before);
    // 删除仍要问；卡上只有同意 / 拒绝，选「完全同意」报参数错。
    expect(h.consent.preCall(session.id, "lark_record_delete")).toMatchObject({ verdict: "ask" });
    expect(h.consent.preCall(session.id, "lark_record_update")).toMatchObject({ verdict: "allow", reason: "full-consent" });
    const removing = h.call(session.id, "lark_record_delete", { record_id: "rec2" });
    const card = await h.pendingCard(session.id);
    expect((card.requestPayload as { options: Array<{ id: string }> }).options.map((option) => option.id)).toEqual(["accept", "decline"]);
    expect(toolCallConfirmationOf(card.requestPayload)?.larkChange).toMatchObject({ operation: "delete", record: { recordId: "rec2", title: "订单导出" }, fields: [] });
    await expect(h.approvalService.decide(card.id, { decision: "acceptForSession" })).rejects.toMatchObject({ statusCode: 400 });
    await h.approvalService.decide(card.id, { decision: "accept" });
    expect(h.text(await removing)).toContain("已以 小苏 的 Lark 身份删除了 「订单导出」");
    expect(await h.tools.cardExtras(session.id, "lark_record_delete", { record_id: "rec1" })).toMatchObject({ options: [{ id: "accept" }, { id: "decline" }] });
  });

  it("兜底确认等太久按未同意，不写、不转草稿", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const controller = new AbortController();
    const pending = h.call(session.id, "lark_record_update", { fields: { 状态: "测试中" } }, controller.signal);
    await h.pendingCard(session.id);
    controller.abort();
    expect(h.text(await pending)).toContain("按没有同意处理，没有执行");
    expect(h.table().records.find((record) => record.record_id === "rec1")?.fields["状态"]).toBe("开发中");
    expect(h.approvals.listBySession(session.id).every((approval) => approval.status !== "pending")).toBe(true);
  });

  it("需求工具在 Lark 行上：不带编号读这一行、评论附件请去 Lark 看；结论笔记存在 LK-n 文件夹；Agent 来问时的卡带预览", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const got = h.text(await h.call(session.id, "requirement_get", {}));
    expect(got).toContain("# LK-12「注册流程简化」");
    expect(got).toContain("这条需求在 Lark：评论用");
    // 评论在 Lark 这一行上（Lark 行评论需求 4.1）：不带编号读评论就是读这一行的 Lark 评论。
    expect(h.text(await h.call(session.id, "requirement_comments", {}))).toContain("这一行还没有评论");
    expect(h.text(await h.call(session.id, "requirement_attachments", {}))).toContain("这条需求在 Lark");
    const saved = h.text(await h.call(session.id, "notes_save", { content: "结论：先做手机号" }));
    expect(saved).toContain(join(".suduo", "requirements", "LK-12-注册流程简化", "notes.md"));
    expect(h.text(await h.call(session.id, "notes_read", {}))).toContain("结论：先做手机号");
    h.setKind("signed_out");
    expect(h.text(await h.call(session.id, "requirement_get", {}))).toContain("SuDuo 记下的标题是「注册流程简化」");
    h.setKind("signed_in");
    const extras = await h.tools.cardExtras(session.id, "lark_record_update", { fields: { 状态: "测试中" } });
    expect(extras).toMatchObject({ options: [{ id: "accept" }, { id: "acceptForSession" }, { id: "decline" }], larkChange: { record: { code: "LK-12" }, fields: [{ name: "状态", current: "开发中", next: "测试中" }] } });
    // 发评论的卡（Lark 行评论需求 4.2）：哪一行、正文、以谁的身份；可以「完全同意」。
    const comment = await h.tools.cardExtras(session.id, "lark_comment_create", { text: "改好了，请复测" });
    expect(comment).toMatchObject({
      options: [{ id: "accept" }, { id: "acceptForSession" }, { id: "decline" }],
      larkComment: { record: { recordId: "rec1", code: "LK-12", title: "注册流程简化" }, replyTo: null, text: "改好了，请复测", identity: { name: "小苏" } },
    });
    expect(await h.tools.cardExtras(session.id, "lark_record_update", { fields: { 不存在: 1 } })).toEqual({ skip: true });
    expect(await h.tools.cardExtras(session.id, "comment_submit", { body: "x" })).toMatchObject({ options: [{ id: "accept" }, { id: "acceptForSession" }, { id: "decline" }] });
  });
});

describe("讨论（房间任务）里的 Lark（X5；需求 4.7、R11，ADR-0022 读的有限例外，技术设计 K12）", () => {
  async function roomTask(h: Awaited<ReturnType<typeof harness>>) {
    const session = h.sessions.create({ projectId: h.project.id, title: "讨论任务", kind: "room_task", state: "active", locale: "zh-CN" });
    h.roomTasks.upsert({
      agentId: "agent-1",
      roomId: "room-1",
      threadRootId: "m-1",
      sessionId: session.id,
      remoteProjectId: PROJECT,
      roomName: "注册流程简化 讨论",
      requirementId: null,
      externalItemId: "item-1",
      requirementVersion: null,
      lastTriggerSeq: 0,
      lastRunId: null,
      createdAt: Date.now(),
    });
    h.grants.set(session.id, sessionToolNames("room_external"));
    return session;
  }

  it("外部讨论的任务会话：不给编号读这一行；只能读这一行链接字段里的 Lark 文档；Lark 的写与找行不能调；不是需求的工具说明", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    h.fake.docs.set("doxcnPrd", { title: "注册流程 PRD", content: "第一节" });
    h.fake.docs.set("doxcnOther", { title: "别的文档", content: "不该读到" });
    const session = await roomTask(h);
    h.context.setRoomExternalTargets((id) =>
      id === "item-1" ? { externalItemId: "item-1", number: 12, title: "注册流程简化", site: "lark", baseToken: BASE, tableId: TABLE, recordId: "rec1" } : null,
    );
    expect(sessionToolNames("room_external")).toEqual([
      "suduo_room_history",
      "suduo_room_search",
      "suduo_room_file_view",
      "suduo_requirement_get",
      "suduo_lark_doc_read",
      "suduo_lark_comment_list",
      "suduo_change_propose",
    ]);
    const got = h.text(await h.call(session.id, "requirement_get", {}));
    expect(got).toContain("# LK-12「注册流程简化」");
    expect(got).toContain("以 小苏 的 Lark 身份读到");
    const doc = await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/docx/doxcnPrd?from=x" });
    expect(doc.isError).toBe(false);
    expect(h.text(doc)).toContain("第一节");
    const other = await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/docx/doxcnOther" });
    expect(other.isError).toBe(true);
    expect(h.text(other)).toContain("讨论里只能读这一行链接字段里的 Lark 文档");
    expect(h.text(other)).toContain("- 需求文档：https://acme.larksuite.com/docx/doxcnPrd");
    expect(h.text(other)).not.toContain("不该读到");
    for (const name of ["lark_record_update", "lark_record_search", "lark_record_get", "notes_save"]) {
      const denied = await h.call(session.id, name, { record_id: "rec1", fields: { 进展: "x" } });
      expect(denied.isError).toBe(true);
    }
    expect(h.table().records.find((record) => record.record_id === "rec1")!.fields["进展"]).not.toBe("x");
  });

  it("这一行不在本项目接过的表里（锚点谁都能建，X5 复核 H1）：读这一行、读它链接的文档都不读；换表前的旧表（接过的）照常读", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    h.fake.docs.set("doxcnPrd", { title: "注册流程 PRD", content: "第一节" });
    const session = await roomTask(h);
    const target = (tableId: string) => ({ externalItemId: "item-1", number: 12, title: "注册流程简化", site: "lark" as const, baseToken: BASE, tableId, recordId: "rec1" });
    h.context.setRoomExternalTargets(() => target(OLD_TABLE));
    const before = h.fake.requests.length;
    const got = await h.call(session.id, "requirement_get", {});
    expect(h.text(got)).toContain("不在本项目接入的 Lark 表里");
    const doc = await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/docx/doxcnPrd" });
    expect(doc.isError).toBe(true);
    expect(h.text(doc)).toContain("不在本项目接入的 Lark 表里");
    expect(h.fake.requests.slice(before).filter((request) => request.path.includes("/bitable/") || request.path.includes("/docx/"))).toEqual([]);
    // 项目接过的旧表（云端从看板的审计推出来）：照常读。
    const fresh = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    fresh.remote.getExternalBoard.mockResolvedValue({ board: boardConfig(), knownTables: [{ baseToken: BASE, tableId: OLD_TABLE }] } as never);
    const oldSession = await roomTask(fresh);
    fresh.context.setRoomExternalTargets(() => ({ ...target(OLD_TABLE), recordId: "recOld" }));
    expect(fresh.text(await fresh.call(oldSession.id, "requirement_get", {}))).toContain("旧表里的一行");
    // 项目断开了 Lark 看板：不读。
    expect(await fresh.larkTools.inRoomScope(PROJECT, BASE, TABLE)).toBe(true);
    const disconnected = await harness({ items: [itemOf({ id: "item-1", number: 12 })], board: null });
    expect(await disconnected.larkTools.inRoomScope(PROJECT, BASE, TABLE)).toBe(false);
  });

  it("所有者没登录：读这一行与读文档都说「只依据讨论回答」，不让 Agent 叫人去登录；本机还没记下这一行的位置时如实说读不到", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })], kind: "signed_out" });
    const session = await roomTask(h);
    h.context.setRoomExternalTargets((id) =>
      id === "item-1" ? { externalItemId: "item-1", number: 12, title: "注册流程简化", site: "lark", baseToken: BASE, tableId: TABLE, recordId: "rec1" } : null,
    );
    const got = h.text(await h.call(session.id, "requirement_get", {}));
    expect(got).toContain("只依据讨论回答");
    expect(got).not.toContain("会话顶部");
    expect(h.text(await h.call(session.id, "lark_doc_read", { url: "https://acme.larksuite.com/docx/doxcnPrd" }))).toContain("只依据讨论回答");
    h.context.setRoomExternalTargets(() => null);
    expect(h.context.toolContext(session.id)).toMatchObject({ external: null, room: { roomId: "room-1" } });
    expect(h.text(await h.call(session.id, "requirement_get", {}))).toContain("这次读不到这个讨论所属的那一行");
  });
});

describe("X4 独立复核的修正", () => {
  const REC1_PUT = `PUT /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/rec1`;
  const CREATE_POST = `POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records`;
  const rec1 = (h: Awaited<ReturnType<typeof harness>>) => h.table().records.find((record) => record.record_id === "rec1")!;

  it("追加按原始值拼（HIGH A）：字符串接一行；纯文字分段合成整段；带链接 / 提及的分段原样保留、末尾加一段；很长也不截断", () => {
    expect(appendToRaw("第一行", "第二行")).toEqual({ value: "第一行\n第二行", text: "第一行\n第二行" });
    expect(appendToRaw(null, "只有它")).toEqual({ value: "只有它", text: "只有它" });
    expect(appendToRaw([{ type: "text", text: "甲" }, { type: "text", text: "乙" }], "丙")).toEqual({ value: "甲乙\n丙", text: "甲乙\n丙" });
    const rich = [{ type: "text", text: "见 " }, { type: "url", text: "PRD", link: "https://a.test/prd" }, { type: "mention", mentionType: "User", text: "@小李", token: "ou_li" }];
    expect(appendToRaw(rich, "补充")).toEqual({ value: [...rich, { type: "text", text: "\n补充" }], text: "见 PRD@小李\n补充" });
    const long = "长".repeat(25_000);
    const appended = appendToRaw([{ type: "text", text: long }], "尾巴");
    expect(appended.text).toHaveLength(25_000 + 3);
    expect(rawText([{ type: "text", text: long }])).toHaveLength(25_000);
  });

  it("执行时追加保留富文本、长文不截断；预览标出只显示了前 2000 字（clipped）", async () => {
    const h = await harness();
    const long = "长".repeat(25_000);
    const rich = [{ type: "url", text: "PRD", link: "https://a.test/prd" }, { type: "text", text: long }];
    rec1(h).fields["进展"] = rich;
    const change = { operation: "update" as const, baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 进展: { append: "A" } } };
    const preview = await h.executor.preview(change);
    expect(preview.ok).toBe(true);
    const field = preview.ok ? preview.preview.fields[0]! : null;
    expect(field).toMatchObject({ name: "进展", appended: "A", clipped: true });
    expect(field?.current).toHaveLength(2_001);
    const result = await h.executor.apply(change);
    expect(rec1(h).fields["进展"]).toEqual([...rich, { type: "text", text: "\nA" }]);
    expect(result.fields[0]).toMatchObject({ name: "进展", appended: "A" });
    expect(result.fields[0]!.value).toHaveLength(3 + 25_000 + 2);
  });

  it("写冲突重试时重新读这一行再拼（HIGH A）：别人刚写进去的不被旧值盖掉", async () => {
    const h = await harness();
    h.fake.on(REC1_PUT, () => {
      // 第一次写时别人刚改了这一格，接口回写冲突；之后照常。
      rec1(h).fields["进展"] = "别人刚写的";
      h.fake.off(REC1_PUT);
      return { json: { code: 1254291, msg: "Write conflict" } };
    });
    const result = await h.executor.apply({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 进展: { append: "A" } } });
    expect(rec1(h).fields["进展"]).toBe("别人刚写的\nA");
    expect(result.fields).toEqual([{ name: "进展", value: "别人刚写的\nA", appended: "A" }]);
  });

  it("新建遇到重复提交（1254608）不再试、说结果未确认；改字段照样重试；请求过快只在执行器一层重试（LOW D）", async () => {
    const h = await harness();
    h.fake.on(CREATE_POST, () => ({ json: { code: 1254608, msg: "Duplicate submit" } }));
    await expect(h.executor.apply({ operation: "create", baseToken: BASE, tableId: TABLE, recordId: null, fields: { 需求名: "新需求" } })).rejects.toBeInstanceOf(LarkWriteUnconfirmedError);
    expect(h.fake.count(CREATE_POST)).toBe(1);
    h.fake.on(REC1_PUT, () => {
      h.fake.off(REC1_PUT);
      return { json: { code: 1254608, msg: "Duplicate submit" } };
    });
    await h.executor.apply({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 状态: "测试中" } });
    expect(h.fake.count(REC1_PUT)).toBe(2);
    expect(rec1(h).fields["状态"]).toBe("测试中");
    // 追加、删行遇到重复提交也不再试（前一次可能已经生效：再试会多追加一遍，删行会读不到这一行）。
    h.fake.on(REC1_PUT, () => ({ json: { code: 1254608, msg: "Duplicate submit" } }));
    await expect(h.executor.apply({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 进展: { append: "A" } } })).rejects.toBeInstanceOf(LarkWriteUnconfirmedError);
    expect(h.fake.count(REC1_PUT)).toBe(3);
    const REC2_DELETE = `DELETE /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/rec2`;
    h.fake.on(REC2_DELETE, () => ({ json: { code: 1254608, msg: "Duplicate submit" } }));
    await expect(h.executor.apply({ operation: "delete", baseToken: BASE, tableId: TABLE, recordId: "rec2", fields: {} })).rejects.toBeInstanceOf(LarkWriteUnconfirmedError);
    expect(h.fake.count(REC2_DELETE)).toBe(1);
    h.fake.off(REC2_DELETE);
    h.fake.off(REC1_PUT);
    // 一直请求过快：执行器试 1 + 3 次，LarkClient 不再各自多试一次（否则是 8 次）。
    h.fake.on(REC1_PUT, () => ({ status: 429, json: { code: 99991400, msg: "too many requests" } }));
    await expect(h.executor.apply({ operation: "update", baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 状态: "待办" } })).rejects.toMatchObject({ kind: "rate_limited" });
    expect(h.fake.count(REC1_PUT)).toBe(3 + 4);
    // 经工具调用：说结果不确定、请用户在 Lark 里核对（不说失败，也不让 Agent 直接重试）。
    h.fake.off(REC1_PUT);
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    h.consent.admit(session.id, "lark_record_create", "user");
    const created = h.text(await h.call(session.id, "lark_record_create", { fields: { 需求名: "新需求" } }));
    expect(created).toContain("结果不确定");
    expect(created).toContain("在 Lark 里核对，不要直接重试");
    expect(h.fake.count(CREATE_POST)).toBe(2);
  });

  it("日期按秒给也认得（MEDIUM B）：小于 1e11 按秒；读不到当前值时预览按字段类型显示成时间", async () => {
    const field = { name: "截止", type: LARK_FIELD_TYPES.dateTime, options: [] };
    expect(parseLarkWrite(field, 1_700_000_000)).toEqual({ ok: true, intent: { kind: "set", value: 1_700_000_000_000, text: "2023-11-14T22:13:20.000Z" } });
    expect(parseLarkWrite(field, "1700000000")).toMatchObject({ ok: true, intent: { value: 1_700_000_000_000 } });
    expect(parseLarkWrite(field, 1_700_000_000_000)).toMatchObject({ ok: true, intent: { value: 1_700_000_000_000 } });
    // 不像时间戳的数（写成数字的日期、9 位数字串）说明取值不对，不悄悄换算成 1970 年代。
    expect(parseLarkWrite(field, 20261017)).toEqual({ ok: false, problem: { kind: "invalid", expected: "date" } });
    expect(parseLarkWrite(field, "123456789")).toEqual({ ok: false, problem: { kind: "invalid", expected: "date" } });
    const h = await harness();
    const change = { operation: "update" as const, baseToken: BASE, tableId: TABLE, recordId: "rec1", fields: { 截止: 1_700_000_000 } };
    await h.executor.preview(change);
    expect(h.executor.placeholder(change).fields).toEqual([{ name: "截止", current: null, next: "2023-11-14T22:13:20.000Z" }]);
    // 卡上的占位预览写别的行时，按缓存里的看板配置找字段类型（不是会话自己的表也显示成时间）。
    const session = await h.requirementsV2.createProjectSession(PROJECT, "zh-CN", {});
    await h.larkTools.config(PROJECT);
    expect(h.larkTools.placeholderPreview(h.context.toolContext(session.id)!, "suduo_lark_record_update", { record_id: "rec2", fields: { 截止: 1_700_000_000 } }).fields).toEqual([
      { name: "截止", current: null, next: "2023-11-14T22:13:20.000Z" },
    ]);
  });

  it("出卡前的补充：云端一时出错照样出卡（读不到当前值）；整体超时也出卡（MEDIUM 2）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const ctx = h.context.toolContext(session.id)!;
    const failing = new LarkTools({ bitable: h.bitable, board: h.board, executor: h.executor, connection: h.connection, remote: { ...h.remote, getExternalBoard: vi.fn(async () => Promise.reject(new Error("团队服务器连不上"))) } });
    expect(await failing.cardPreview(ctx, "suduo_lark_record_delete", { record_id: "rec2" })).toEqual({
      skip: false,
      larkChange: { operation: "delete", record: { recordId: "rec2", title: "", code: null }, fields: [], identity: { name: "小苏" }, previewError: "unreadable" },
    });
    const hanging = new LarkTools({ bitable: h.bitable, board: h.board, executor: h.executor, connection: h.connection, remote: { ...h.remote, getExternalBoard: vi.fn(() => new Promise<never>(() => undefined)) } });
    expect(await hanging.cardPreview(ctx, "suduo_lark_record_update", { fields: { 状态: "测试中" } }, 30)).toMatchObject({
      skip: false,
      larkChange: { operation: "update", record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" }, fields: [{ name: "状态", next: "测试中" }], previewError: "timeout" },
    });
    // Lark 用不了与参数不对仍不出卡（K22）。
    h.setKind("signed_out");
    expect(await h.larkTools.cardPreview(ctx, "suduo_lark_record_delete", { record_id: "rec2" })).toEqual({ skip: true });
  });

  it("删除的通行票按参数对上（MEDIUM 2）：同意删 A 的票不会被删 B 的调用用掉", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    h.consent.admit(session.id, "lark_record_delete", "user", { record_id: "rec2" });
    // 删别的行：没有它的票，兜底挂起来问。
    const other = h.call(session.id, "lark_record_delete", { record_id: "rec1" });
    const card = await h.pendingCard(session.id);
    expect(toolCallConfirmationOf(card.requestPayload)?.arguments).toEqual({ record_id: "rec1" });
    await h.approvalService.decide(card.id, { decision: "decline" });
    expect(h.text(await other)).toContain("没有同意");
    expect(h.table().records.some((record) => record.record_id === "rec1")).toBe(true);
    // 票上的那一行：直接执行，不再问。
    const before = h.approvals.listBySession(session.id).length;
    expect(h.text(await h.call(session.id, "lark_record_delete", { record_id: "rec2" }))).toContain("删除了");
    expect(h.approvals.listBySession(session.id)).toHaveLength(before);
    expect(h.table().records.some((record) => record.record_id === "rec2")).toBe(false);
    // 改字段的票不看参数（照旧）。
    h.consent.admit(session.id, "lark_record_update", "user", { fields: { 状态: "待办" } });
    expect(h.consent.takeTicket(session.id, "lark_record_update", { fields: { 状态: "测试中" } })).toBe(true);
  });

  it("运行时出卡前的补充有总时限（HIGH 1）：卡住或出错都按工具名给选项、照样出卡，删除没有完全同意", async () => {
    const hanging = { describe: () => null, preCall: () => ({ verdict: "ask" }) as never, cardExtras: () => new Promise<never>(() => undefined) };
    expect(await toolCardExtras(hanging, "s1", "lark_record_delete", { record_id: "rec1" }, 20)).toEqual({ options: [{ id: "accept", decision: "accept" }, { id: "decline", decision: "decline" }] });
    const failing = { ...hanging, cardExtras: async () => Promise.reject(new Error("boom")) };
    expect(await toolCardExtras(failing, "s1", "lark_record_update", {}, 20)).toMatchObject({ options: [{ id: "accept" }, { id: "acceptForSession" }, { id: "decline" }] });
  });

  it("运行时的工具闸门把「只读」传下去（LOW F）：只读档里写工具一律拒", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    h.call(session.id, "lark_fields", {}).catch(() => undefined);
    const gate = suDuoToolGateOf(() => h.consent, async () => ({ options: [] }));
    expect(gate.preCall(session.id, "lark_record_update", { readonly: true })).toMatchObject({ verdict: "deny", reason: "readonly" });
    expect(gate.preCall(session.id, "lark_record_update")).toMatchObject({ verdict: "ask" });
  });

  it("读不到这一行时需求卡照样给链接（R27）：线程重建与接着做用锚点记下的链接，锚点也查不到时用表的链接（LOW 6）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12, url: "https://acme.larksuite.com/record/rec1" })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    h.setKind("signed_out");
    expect((await h.context.rebuildSetup(session.id))?.developerInstructions).toContain("在 Lark 打开：https://acme.larksuite.com/record/rec1");
    await h.requirementsV2.continueSession(session.id, "zh-CN", {});
    expect(h.runtime.threadStarts.at(-1)?.developerInstructions).toContain("在 Lark 打开：https://acme.larksuite.com/record/rec1");
    h.remote.listExternalItems.mockRejectedValue(new Error("团队服务器连不上"));
    const tableUrl = `https://www.larksuite.com/base/${BASE}?table=${TABLE}`;
    expect((await h.context.rebuildSetup(session.id))?.developerInstructions).toContain(`在 Lark 打开：${tableUrl}`);
    await h.requirementsV2.continueSession(session.id, "zh-CN", {});
    expect(h.runtime.threadStarts.at(-1)?.developerInstructions).toContain(`在 Lark 打开：${tableUrl}`);
  });
});

describe("X7 复核：缓存、挂工具与会话横幅的信号", () => {
  it("建会话时查看板配置：云端一时出错按「挂」（调用时再看，K13 / K22）；云端明确答复没接或没有这个接口（404）不挂", async () => {
    const h = await harness();
    h.remote.getExternalBoard.mockRejectedValueOnce(new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.unavailable));
    expect(await h.context.larkMounted(PROJECT)).toBe(true);
    h.remote.getExternalBoard.mockRejectedValueOnce(new ApiError(404, "NOT_FOUND", (t) => t.remote.unavailable));
    expect(await h.context.larkMounted(PROJECT)).toBe(false);
    h.remote.getExternalBoard.mockResolvedValueOnce({ board: null });
    expect(await h.context.larkMounted(PROJECT)).toBe(false);
  });

  it("接入看板后马上开的会话就挂 Lark 工具：本机改了配置（或云端推来）时丢掉工具的配置缓存（M3）", async () => {
    const h = await harness({ board: null });
    expect(await h.context.larkMounted(PROJECT)).toBe(false);
    h.remote.getExternalBoard.mockResolvedValue({ board: boardConfig() });
    // 30 秒的配置缓存还记着「没接」。
    expect(await h.context.larkMounted(PROJECT)).toBe(false);
    h.larkTools.dropProject(PROJECT);
    expect(await h.context.larkMounted(PROJECT)).toBe(true);
    // 断开同理。
    h.remote.getExternalBoard.mockResolvedValue({ board: null });
    h.larkTools.dropAll();
    expect(await h.context.larkMounted(PROJECT)).toBe(false);
  });

  it("会话里的写工具与确认写入提案写成之后通知丢看板缓存（看板与详情读到写入后的值，M3）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const writing = h.call(session.id, "lark_record_update", { fields: { 状态: "测试中" } });
    await h.approvalService.decide((await h.pendingCard(session.id)).id, { decision: "accept" });
    expect((await writing).isError).toBe(false);
    expect(h.afterWrite).toHaveBeenCalledWith(PROJECT);
  });

  it("丢缓存之前发起、之后才回来的整表读取不写回缓存（写入前读到的旧值不盖回去，X7 复核）；别处写了只丢数据、不丢看板配置", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const search = `POST /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/search`;
    let calls = 0;
    h.fake.on(search, async () => {
      calls += 1;
      const title = calls === 1 ? "写入前" : "写入后";
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 150));
      return { json: { code: 0, msg: "success", data: { items: [{ record_id: "rec1", fields: { 需求名: title, 状态: "待办" } }], has_more: false, total: 1 } } };
    });
    const before = h.call(session.id, "lark_record_search", { query: "写入" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 云端推来这一行有了写入记录（别处写的）。
    const configsBefore = h.remote.getExternalBoard.mock.calls.length;
    h.larkTools.dropData(PROJECT);
    expect(h.text(await before)).toContain("写入前");
    expect(h.text(await h.call(session.id, "lark_record_search", { query: "写入" }))).toContain("写入后");
    expect(calls).toBe(2);
    // 看板配置还在缓存里（没有为它再去云端）。
    expect(h.remote.getExternalBoard.mock.calls.length).toBe(configsBefore);
  });

  it("Lark 工具没做成、而本机的 Lark 用不了：入账时在条目上记 larkUnavailable（会话页据此才提示登录，M6）；能用、或别的工具都不记", async () => {
    const h = await harness({ kind: "signed_out" });
    const completed = (tool: string, success: boolean): RuntimeEventDraft =>
      ({ type: "item.completed", payload: { item: { type: "dynamicToolCall", id: "i1", tool, success, contentItems: [] } }, threadRef: null, turnRef: null, ts: 1 }) as unknown as RuntimeEventDraft;
    const itemOfEvent = (event: RuntimeEventDraft) => (event.payload as { item: Record<string, unknown> }).item;
    expect(itemOfEvent(h.tools.decorate(completed("suduo_lark_record_get", false)))["larkUnavailable"]).toBe("signed_out");
    // 成功的、不是 Lark 的工具：不记。
    expect(itemOfEvent(h.tools.decorate(completed("suduo_lark_record_get", true)))["larkUnavailable"]).toBeUndefined();
    expect(itemOfEvent(h.tools.decorate(completed("suduo_requirement_get", false)))["larkUnavailable"]).toBeUndefined();
    h.setKind("needs_relogin");
    expect(itemOfEvent(h.tools.decorate(completed("suduo_lark_record_update", false)))["larkUnavailable"]).toBe("needs_relogin");
    // 登录着时没做成（比如行不在表里）：不记。
    h.setKind("signed_in");
    expect(itemOfEvent(h.tools.decorate(completed("suduo_lark_record_get", false)))["larkUnavailable"]).toBeUndefined();
  });
});

describe("列表、我的工作、试做标签用 LK-n", () => {
  it("会话列表与我的工作带外部条目（requirement 仍只表示 SuDuo 需求，不按需求查云端）", async () => {
    const h = await harness();
    const session = await h.requirementsV2.createLarkRecordSession(PROJECT, "rec1", "zh-CN", {});
    const list = new SessionListService({ list: new SessionListRepository(h.database), threads: h.threads, events: new EventRepository(h.database), approvals: h.approvals });
    const item = list.list({ state: "active" }, "zh-CN").items.find((entry) => entry.id === session.id)!;
    expect(item.requirement).toBeNull();
    expect(item.externalItem).toEqual({ externalItemId: "item-20", number: 20, title: "注册流程简化", recordId: "rec1", baseToken: BASE, tableId: TABLE });
    expect(item.project.remoteProjectId).toBe(PROJECT);
    const listRequirementsByIds = vi.fn(async () => []);
    const workbench = new MyWorkbenchService({
      refs: new RequirementSessionRefRepository(h.database),
      externalRefs: h.externalRefs,
      approvals: h.approvals,
      sessions: h.sessions,
      events: new EventRepository(h.database),
      projects: new ProjectRepository(h.database),
      mappings: { list: () => [] },
      remote: { getProjectStats: vi.fn(), listAudit: vi.fn(), listRequirementsByIds } as never,
    });
    const response = await workbench.getWorkbench("zh-CN");
    const card = response.sessions.status === "ready" ? response.sessions.data.find((entry) => entry.sessionId === session.id) : undefined;
    expect(card).toMatchObject({ requirement: null, externalItem: { remoteProjectId: PROJECT, externalItemId: "item-20", number: 20, title: "注册流程简化", recordId: "rec1" } });
    expect(listRequirementsByIds.mock.calls.flat(2)).not.toContain("item-20");
    expect(formatTargetCode({ kind: "external", source: "lark", number: 20 })).toBe("LK-20");
    expect(formatTargetCode({ kind: "requirement", number: 3 })).toBe("REQ-3");
    // 试做从 Lark 行发起：本机项目 + 外部条目（标签 LK-n）。
    const local = await h.requirementsV2.localProjectFor({ remoteProjectId: PROJECT, larkRecordId: "rec1" });
    expect(local).toMatchObject({ remoteProjectId: PROJECT, requirement: null, external: { id: "item-20", number: 20, title: "注册流程简化" } });
  });
});

describe("在 Lark 的一行下建讨论（X5，需求 4.7）", () => {
  it("先建立或合并锚点（LK-n）再在云端建讨论；没登录 Lark 也能建（标题快照不被空标题覆盖）；外部条目 id 不发需求接口", async () => {
    const h = await harness();
    const room = await h.requirementsV2.createLarkRecordRoom(PROJECT, "rec1", { name: "注册流程简化 讨论", memberIds: ["user-2"] });
    expect(room).toMatchObject({ id: "room-x" });
    expect(h.remote.createExternalItemRoom).toHaveBeenCalledWith("item-20", { name: "注册流程简化 讨论", memberIds: ["user-2"] });
    expect(h.items).toEqual([expect.objectContaining({ id: "item-20", recordId: "rec1", titleSnapshot: "注册流程简化" })]);
    // 第二次在同一行下建：合并到同一个锚点。
    h.setKind("signed_out");
    await h.requirementsV2.createLarkRecordRoom(PROJECT, "rec1", {});
    expect(h.remote.createExternalItemRoom).toHaveBeenLastCalledWith("item-20", {});
    expect(h.items).toHaveLength(1);
    expect(h.items[0]!.titleSnapshot).toBe("注册流程简化");
  });

  it("本机端点：名字、拉的人、旧表的 base / table 交给服务；类型不对报 400", async () => {
    const createLarkRecordRoom = vi.fn(async () => ({ id: "room-new" }));
    const context = createMinimalHttpContext(new FakeRuntime(), { requirementsV2: { createLarkRecordRoom } as unknown as RequirementsV2Service });
    cleanups.push(() => context.close());
    const post = (payload: Record<string, unknown>) =>
      context.server.inject({
        method: "POST",
        url: `/api/v2/projects/${PROJECT}/lark/records/rec1/rooms`,
        headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" },
        payload,
      });
    expect((await post({ name: " 注册流程简化 讨论 ", memberIds: ["u-1"], baseToken: BASE, tableId: OLD_TABLE })).statusCode).toBe(201);
    expect(createLarkRecordRoom).toHaveBeenCalledWith(PROJECT, "rec1", { name: "注册流程简化 讨论", memberIds: ["u-1"] }, { baseToken: BASE, tableId: OLD_TABLE });
    expect((await post({})).statusCode).toBe(201);
    expect(createLarkRecordRoom).toHaveBeenLastCalledWith(PROJECT, "rec1", {}, {});
    expect((await post({ name: 1 })).statusCode).toBe(400);
    expect((await post({ memberIds: [1] })).statusCode).toBe(400);
    expect((await post({ tableId: 1 })).statusCode).toBe(400);
  });
});

describe("本机端点 POST /api/v2/projects/:projectId/lark/records/:recordId/sessions", () => {
  it("开工选项与旧表的 base / table 交给服务；多余字段与非字符串报 400；语言头按会话语言", async () => {
    const createLarkRecordSession = vi.fn(async () => ({ id: "s-new" }));
    const context = createMinimalHttpContext(new FakeRuntime(), { requirementsV2: { createLarkRecordSession } as unknown as RequirementsV2Service });
    cleanups.push(() => context.close());
    const post = (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
      context.server.inject({
        method: "POST",
        url: `/api/v2/projects/${PROJECT}/lark/records/rec1/sessions`,
        headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", ...headers },
        payload,
      });
    const created = await post({ agentId: "codex", approvalMode: "ask", baseToken: BASE, tableId: OLD_TABLE }, { "x-suduo-locale": "en" });
    expect(created.statusCode).toBe(201);
    expect(createLarkRecordSession).toHaveBeenCalledWith(PROJECT, "rec1", "en", { agentId: "codex", approvalMode: "ask" }, { baseToken: BASE, tableId: OLD_TABLE });
    expect((await post({}, { "x-suduo-locale": "zh-CN" })).statusCode).toBe(201);
    expect(createLarkRecordSession).toHaveBeenLastCalledWith(PROJECT, "rec1", "zh-CN", {}, {});
    expect((await post({ title: "x" })).statusCode).toBe(400);
    expect((await post({ tableId: 1 })).statusCode).toBe(400);
  });
});

describe("讨论里的改动提案（X6；需求 4.8、R11、R12、R16、R18、R26；技术设计 4.4、K21；ADR-0022）", () => {
  const ROOM_TARGET = { externalItemId: "item-1", number: 12, title: "注册流程简化", site: "lark" as const, baseToken: BASE, tableId: TABLE, recordId: "rec1" };

  async function proposalTask(h: Awaited<ReturnType<typeof harness>>, options: { runId?: string | null; target?: typeof ROOM_TARGET | null } = {}) {
    const session = h.sessions.create({ projectId: h.project.id, title: "讨论任务", kind: "room_task", state: "active", locale: "zh-CN" });
    h.roomTasks.upsert({
      agentId: "agent-1",
      roomId: "room-1",
      threadRootId: "m-1",
      sessionId: session.id,
      remoteProjectId: PROJECT,
      roomName: "注册流程简化 讨论",
      requirementId: null,
      externalItemId: "item-1",
      requirementVersion: null,
      lastTriggerSeq: 0,
      lastRunId: null,
      createdAt: Date.now(),
    });
    h.grants.set(session.id, sessionToolNames("room_external"));
    h.context.setRoomExternalTargets(() => (options.target === undefined ? ROOM_TARGET : options.target));
    h.context.setRoomActiveRun((id) => (id === session.id ? (options.runId === undefined ? "run-1" : options.runId) : null));
    return session;
  }

  const rec1 = (h: Awaited<ReturnType<typeof harness>>) => h.table().records.find((record) => record.record_id === "rec1")!;

  it("工具只挂在外部讨论的房间任务上，判为只读（只存 SuDuo 自己的提案）；说明按会话语言", () => {
    expect(sessionToolNames("room_external")).toContain("suduo_change_propose");
    for (const scope of ["room", "room_requirement", "requirement", "project", "external"] as const) {
      expect(sessionToolNames(scope)).not.toContain("suduo_change_propose");
    }
    expect(suDuoToolRisk("suduo_change_propose")).toBe("read");
    const zh = sessionToolSpecs("room_external", "zh-CN").find((spec) => spec.name === "suduo_change_propose")!;
    expect(zh.description).toContain("改动提案");
    expect(zh.inputSchema).toMatchObject({ required: ["operation"], properties: { operation: { enum: ["update", "create", "delete"] } } });
    const en = sessionToolSpecs("room_external", "en").find((spec) => spec.name === "suduo_change_propose")!;
    expect(en.description).toContain("Propose a change to Lark");
    // 开场规则：要改 Lark 时提改动提案，不再叫人去 Lark 里改。
    expect(messagesFor("zh-CN").roomPrompt.setup.externalToolRules.join("\n")).toContain("suduo_change_propose");
    expect(messagesFor("en").roomPrompt.setup.externalToolRules.join("\n")).toContain("suduo_change_propose");
  });

  it("所有者读得到：以所有者身份校验，记下字段 id 与名字、标题；不写 Lark；回 Agent 一句确认", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await proposalTask(h);
    const writesBefore = h.fake.requests.filter((request) => request.method !== "GET" && request.path.includes("/records")).length;
    const result = await h.call(session.id, "change_propose", { operation: "update", fields: { 进展: { append: "10/17 已接入验证码服务" }, 状态: "测试中" } });
    expect(result.isError).toBe(false);
    expect(h.text(result)).toContain("已提出改动提案：LK-12「注册流程简化」");
    expect(h.text(result)).toContain("改字段 · 进展（追加） · 状态");
    expect(h.text(result)).not.toContain("未校验");
    expect(h.remote.createChangeProposal).toHaveBeenCalledWith("run-1", {
      operation: "update",
      recordId: "rec1",
      title: "注册流程简化",
      validated: true,
      fields: [
        { fieldId: "fldProgress", name: "进展", mode: "append", value: "10/17 已接入验证码服务", text: "10/17 已接入验证码服务" },
        { fieldId: "fldStatus", name: "状态", mode: "set", value: "测试中", text: "测试中" },
      ],
    });
    // 提案本身不写 Lark（只有 search / batch_get / fields 这类读）。
    expect(h.fake.requests.filter((request) => request.method !== "GET" && request.path.includes("/records") && !request.path.endsWith("/search") && !request.path.endsWith("/batch_get")).length).toBe(writesBefore);
    expect(rec1(h).fields["状态"]).toBe("开发中");

    // 输入不对（读得到时）：说明交回 Agent，不提。
    const unknown = await h.call(session.id, "change_propose", { operation: "update", fields: { 不存在: "x" } });
    expect(unknown.isError).toBe(true);
    expect(h.text(unknown)).toContain("表里没有字段「不存在」");
    const badOption = await h.call(session.id, "change_propose", { operation: "update", fields: { 状态: "上线了" } });
    expect(h.text(badOption)).toContain("没有选项「上线了」");
    expect(h.text(await h.call(session.id, "change_propose", { operation: "rename" }))).toContain("operation 要写");
    expect(h.text(await h.call(session.id, "change_propose", { operation: "update" }))).toContain("fields");
    expect(h.remote.createChangeProposal).toHaveBeenCalledTimes(1);
    // 别的行不读（行在不在表里由点按者预览时核对）：照样收下、标未校验。
    const otherRow = await h.call(session.id, "change_propose", { operation: "delete", record_id: "recNope" });
    expect(h.text(otherRow)).toContain("没有读那一行");
    expect(h.remote.createChangeProposal).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ operation: "delete", recordId: "recNope", validated: false }));

    // 删除缺省是讨论所属的那一行；新建记下新行的标题。
    await h.call(session.id, "change_propose", { operation: "delete" });
    expect(h.remote.createChangeProposal).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ operation: "delete", recordId: "rec1", fields: [], validated: true }));
    await h.call(session.id, "change_propose", { operation: "create", fields: { 需求名: "注册验证码", 状态: "待办" } });
    expect(h.remote.createChangeProposal).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ operation: "create", recordId: null, title: "注册验证码", validated: true }));
  });

  it("所有者读不到（没登录）：按字段名收下、标为未校验（K21）；告诉 Agent 确认的人会再核对", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })], kind: "signed_out" });
    const session = await proposalTask(h);
    const result = await h.call(session.id, "change_propose", { operation: "update", fields: { 进展: { append: "补一句" }, 工时: 3 } });
    expect(result.isError).toBe(false);
    expect(h.text(result)).toContain("未校验");
    expect(h.remote.createChangeProposal).toHaveBeenCalledWith("run-1", {
      operation: "update",
      recordId: "rec1",
      title: "注册流程简化",
      validated: false,
      fields: [
        { fieldId: null, name: "进展", mode: "append", value: "补一句", text: "补一句" },
        { fieldId: null, name: "工时", mode: "set", value: 3, text: "3" },
      ],
    });
    expect(h.fake.requests.filter((request) => request.path.includes("/bitable/"))).toEqual([]);
    // 追加要是一段文字（不读 Lark 也能看出来）。
    expect(h.text(await h.call(session.id, "change_propose", { operation: "update", fields: { 进展: { append: 3 } } }))).toContain("append 要写一段文字");
  });

  it("改别的行：所有者的凭据只读「这一行」，别的行只核对字段与取值、不读那一行，提案标为未校验、不带标题（X6 复核 M2）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const session = await proposalTask(h);
    const before = h.fake.requests.length;
    const result = await h.call(session.id, "change_propose", { operation: "update", record_id: "rec2", fields: { 状态: "开发中" } });
    expect(result.isError).toBe(false);
    expect(h.text(result)).toContain("没有读那一行");
    expect(h.text(result)).not.toContain("订单导出");
    expect(h.remote.createChangeProposal).toHaveBeenLastCalledWith("run-1", {
      operation: "update",
      recordId: "rec2",
      title: "",
      validated: false,
      fields: [{ fieldId: "fldStatus", name: "状态", mode: "set", value: "开发中", text: "开发中" }],
    });
    // 只读了字段清单，没有按行读（batch_get / search）。
    expect(h.fake.requests.slice(before).filter((request) => request.path.endsWith("/batch_get") || request.path.endsWith("/search"))).toEqual([]);
    // 字段不对照样交回说明。
    expect(h.text(await h.call(session.id, "change_propose", { operation: "update", record_id: "rec2", fields: { 不存在: "x" } }))).toContain("表里没有字段「不存在」");
    await h.call(session.id, "change_propose", { operation: "delete", record_id: "rec2" });
    expect(h.remote.createChangeProposal).toHaveBeenLastCalledWith("run-1", expect.objectContaining({ operation: "delete", recordId: "rec2", title: "", validated: false }));
  });

  it("范围：讨论所属那一行来自之前接的表、或不在本项目接过的表里时不提；本机没记下这次任务时如实说明", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    h.remote.getExternalBoard.mockResolvedValue({ board: boardConfig(), knownTables: [{ baseToken: BASE, tableId: OLD_TABLE }] } as never);
    const oldRow = await proposalTask(h, { target: { ...ROOM_TARGET, tableId: OLD_TABLE, recordId: "recOld" } });
    expect(h.text(await h.call(oldRow.id, "change_propose", { operation: "update", fields: { 备注: "x" } }))).toContain("之前接的表");

    const other = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const outside = await proposalTask(other, { target: { ...ROOM_TARGET, tableId: "tblElsewhere" } });
    expect(other.text(await other.call(outside.id, "change_propose", { operation: "update", fields: { 进展: "x" } }))).toContain("不在本项目接入的 Lark 表里");
    const noRun = await proposalTask(other, { runId: null });
    expect(other.text(await other.call(noRun.id, "change_propose", { operation: "update", fields: { 进展: "x" } }))).toContain("没能提出提案");
    const noTarget = await proposalTask(other, { target: null });
    expect(other.text(await other.call(noTarget.id, "change_propose", { operation: "update", fields: { 进展: "x" } }))).toContain("这次读不到这个讨论所属的那一行");
    expect(other.remote.createChangeProposal).not.toHaveBeenCalled();
    expect(h.remote.createChangeProposal).not.toHaveBeenCalled();
  });

  async function proposed(h: Awaited<ReturnType<typeof harness>>, input: Partial<CreateChangeProposalRequest> = {}) {
    return h.remote.createChangeProposal("run-1", {
      operation: "update",
      recordId: "rec1",
      title: "注册流程简化",
      validated: true,
      fields: [{ fieldId: "fldProgress", name: "进展", mode: "append", value: "10/17 已接入验证码服务", text: "10/17 已接入验证码服务" }],
      ...input,
    });
  }

  it("预览以看的人本人的身份读当前内容（追加显示原内容 + 新的一段、以谁的身份）；字段改了名按 id 认出并告知；未校验的对不上就说明", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const proposal = await proposed(h);
    const preview = await h.changeProposals.preview(proposal.id, "zh-CN");
    expect(preview.problems).toEqual([]);
    expect(preview.renamed).toEqual([]);
    expect(preview.preview).toMatchObject({
      operation: "update",
      record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" },
      identity: { name: "小苏" },
      fields: [{ name: "进展", current: "10/16 完成手机号登录改造", appended: "10/17 已接入验证码服务" }],
    });

    // 字段改了名：按字段 id 找回现在的名字（另起一个，避开 30 秒的字段缓存）。
    const later = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    later.table().fields.find((field) => field.field_id === "fldProgress")!.field_name = "进度说明";
    later.table().records[0]!.fields["进度说明"] = later.table().records[0]!.fields["进展"];
    delete later.table().records[0]!.fields["进展"];
    const renamed = await later.changeProposals.preview((await proposed(later)).id, "zh-CN");
    expect(renamed.renamed).toEqual([{ from: "进展", to: "进度说明" }]);
    expect(renamed.preview.fields[0]).toMatchObject({ name: "进度说明", appended: "10/17 已接入验证码服务" });

    // 未校验、按名字对不上：说明（不挡确认）。
    const unvalidated = await proposed(later, { validated: false, fields: [{ fieldId: null, name: "工时", mode: "set", value: 3, text: "3" }] });
    const problems = await later.changeProposals.preview(unvalidated.id, "zh-CN");
    expect(problems.problems).toEqual(["表里没有字段「工时」（可能改了名、删了，或名字写错了）。"]);
    expect(problems.preview.fields).toEqual([{ name: "工时", current: null, next: "3" }]);
    const english = await later.changeProposals.preview(unvalidated.id, "en");
    expect(english.problems[0]).toContain('The table has no field "工时"');
  });

  it("确认写入：以点按者本人的身份执行，云端追加「已写入」（带 Lark 账号、写的是哪一行），另记写入记录（来源是这条提案）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const proposal = await proposed(h);
    const response = await h.changeProposals.apply(proposal.id, "zh-CN");
    expect(response).toMatchObject({ outcome: "applied", recorded: true, proposal: { status: "applied" } });
    expect(rawText(rec1(h).fields["进展"])).toBe("10/16 完成手机号登录改造\n10/17 已接入验证码服务");
    expect(h.remote.decideChangeProposal).toHaveBeenCalledWith(proposal.id, { decision: "applied", larkUser: { openId: "ou_me", name: "小苏" }, result: { recordId: "rec1" } });
    // 写成了：丢掉这个项目的看板缓存（X7 复核 M3）。
    expect(h.afterWrite).toHaveBeenCalledWith(PROJECT);
    await vi.waitFor(() => expect(h.remote.recordExternalWrite).toHaveBeenCalled());
    expect(h.remote.recordExternalWrite).toHaveBeenCalledWith("item-1", {
      operation: "update",
      recordId: "rec1",
      fields: [{ name: "进展", value: "+ 10/17 已接入验证码服务" }],
      larkUser: { openId: "ou_me", name: "小苏" },
      origin: { kind: "proposal", ref: proposal.id },
    });
    // 已写入之后再点（例如另一个人没看到推送）：照样执行（不按状态拒绝，K7）——同一字段被追加两次，人能在 Lark 里改回。
    expect((await h.changeProposals.apply(proposal.id, "zh-CN")).outcome).toBe("applied");
    expect(rawText(rec1(h).fields["进展"]).split("10/17 已接入验证码服务")).toHaveLength(3);

    // 新建一行：先合并出新行的锚点，再记写入记录。
    const create = await proposed(h, { operation: "create", recordId: null, title: "注册验证码", fields: [{ fieldId: "fldTitle", name: "需求名", mode: "set", value: "注册验证码", text: "注册验证码" }] });
    expect((await h.changeProposals.apply(create.id, "zh-CN")).outcome).toBe("applied");
    await vi.waitFor(() => expect(h.remote.ensureExternalItem).toHaveBeenCalledWith(PROJECT, expect.objectContaining({ baseToken: BASE, tableId: TABLE, title: "注册验证码" })));
    await vi.waitFor(() => expect(h.remote.recordExternalWrite).toHaveBeenLastCalledWith("item-20", expect.objectContaining({ operation: "create", origin: { kind: "proposal", ref: create.id } })));
  });

  it("写入失败：记「写入失败」与原因（没权限、行已删、字段已改名），不自动重试；之后照样可以再确认", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const proposal = await proposed(h);
    const put = `PUT /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/records/rec1`;
    h.fake.on(put, () => ({ json: { code: 1254304, msg: "permission denied" } }));
    const denied = await h.changeProposals.apply(proposal.id, "zh-CN");
    expect(denied).toMatchObject({ outcome: "failed", recorded: true, message: "你的 Lark 账号没有编辑这张表（或这一行）的权限。", proposal: { status: "failed" } });
    expect(h.remote.decideChangeProposal).toHaveBeenLastCalledWith(proposal.id, {
      decision: "failed",
      larkUser: { openId: "ou_me", name: "小苏" },
      result: { code: "permission", message: "你的 Lark 账号没有编辑这张表（或这一行）的权限。" },
    });
    expect(h.fake.count(put)).toBe(1);
    expect(h.remote.recordExternalWrite).not.toHaveBeenCalled();
    // 真的去写过（结果是失败）：照样丢看板缓存（X7 复核）。
    expect(h.afterWrite).toHaveBeenCalledWith(PROJECT);

    h.fake.off(put);
    expect((await h.changeProposals.apply(proposal.id, "zh-CN")).outcome).toBe("applied");

    const gone = await proposed(h, { recordId: "recGone" });
    expect(await h.changeProposals.apply(gone.id, "zh-CN")).toMatchObject({ outcome: "failed" });
    expect(h.remote.decideChangeProposal).toHaveBeenLastCalledWith(gone.id, expect.objectContaining({ result: expect.objectContaining({ code: "record_not_found" }) }));
    const renamedAway = await proposed(h, { validated: false, fields: [{ fieldId: null, name: "旧字段", mode: "set", value: "x", text: "x" }] });
    await h.changeProposals.apply(renamedAway.id, "zh-CN");
    expect(h.remote.decideChangeProposal).toHaveBeenLastCalledWith(renamedAway.id, expect.objectContaining({ result: expect.objectContaining({ code: "field_changed", field: "旧字段" }) }));

    // 项目已不再接这张表（换表 / 断开）：说明原因、记为失败，不写（另起一个，避开 30 秒的看板配置缓存）。
    const switched = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    switched.remote.getExternalBoard.mockResolvedValue({ board: { ...boardConfig(), tableId: "tblNew" } } as never);
    const outside = await proposed(switched);
    expect(await switched.changeProposals.apply(outside.id, "zh-CN")).toMatchObject({ outcome: "failed", message: expect.stringContaining("不在本项目现在接入的 Lark 表里") });
    expect(switched.fake.requests.filter((request) => request.method === "PUT")).toEqual([]);
  });

  it("对不上的提案：字段 id 现在叫别的名字、表里又另有一个提案时那个名字的字段——预览说明，执行记为失败、不写（X6 复核 M1）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    // 提案说改「进展」，记下的字段 id 却是「状态」的。
    const crafted = await proposed(h, { fields: [{ fieldId: "fldStatus", name: "进展", mode: "set", value: "测试中", text: "x" }] });
    const preview = await h.changeProposals.preview(crafted.id, "zh-CN");
    expect(preview.problems).toEqual([expect.stringContaining("字段「进展」对不上：提案记下的字段现在叫「状态」")]);
    expect(preview.renamed).toEqual([]);
    expect(await h.changeProposals.apply(crafted.id, "zh-CN")).toMatchObject({ outcome: "failed" });
    expect(h.remote.decideChangeProposal).toHaveBeenLastCalledWith(crafted.id, expect.objectContaining({ decision: "failed", result: expect.objectContaining({ code: "field_changed", field: "进展" }) }));
    expect(rec1(h).fields["状态"]).toBe("开发中");
    expect(h.fake.requests.filter((request) => request.method === "PUT")).toEqual([]);
  });

  it("写之前就失败（读字段清单连不上）：记「没有写入」而不是「结果未确认」；讨论或那一行对不上时 404（X6 复核 M3、L1）", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const proposal = await proposed(h);
    h.fake.on(`GET /open-apis/bitable/v1/apps/${BASE}/tables/${TABLE}/fields`, () => ({ destroy: true }));
    expect(await h.changeProposals.apply(proposal.id, "zh-CN")).toMatchObject({ outcome: "failed", message: expect.stringContaining("没有写入") });
    expect(h.remote.decideChangeProposal).toHaveBeenLastCalledWith(proposal.id, expect.objectContaining({ result: expect.objectContaining({ code: "other" }) }));
    expect(h.fake.requests.filter((request) => request.method === "PUT")).toEqual([]);
    // 看板配置一时取不到（云端出错）：不记决定，交给界面说明。
    const cloudDown = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const other = await proposed(cloudDown);
    cloudDown.remote.getExternalBoard.mockRejectedValue(new Error("cloud down"));
    await expect(cloudDown.changeProposals.apply(other.id, "zh-CN")).rejects.toThrow("cloud down");
    expect(cloudDown.remote.decideChangeProposal).not.toHaveBeenCalled();
    // 讨论的那一行与提案对不上：找不到（404），不是冲突。
    cloudDown.remote.getRoom.mockResolvedValueOnce({ id: "room-1", projectId: PROJECT, kind: "external", externalItem: null } as never);
    await expect(cloudDown.changeProposals.preview(other.id, "zh-CN")).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
  });

  it("预览：这一行不在项目现在接入的表里时说明原因（不读）；别的行的标题以看的人本人读到的为准", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    h.remote.getExternalBoard.mockResolvedValue({ board: { ...boardConfig(), tableId: "tblNew" } } as never);
    const outside = await proposed(h);
    const preview = await h.changeProposals.preview(outside.id, "zh-CN");
    expect(preview.problems).toEqual(["这一行不在本项目现在接入的 Lark 表里，SuDuo 不写它：请在 Lark 里处理。"]);
    expect(h.fake.requests.filter((request) => request.path.includes("/bitable/"))).toEqual([]);
    const other = await harness({ items: [itemOf({ id: "item-1", number: 12 })] });
    const crafted = await proposed(other, { operation: "delete", recordId: "rec2", title: "随便写的标题", fields: [] });
    const deletion = await other.changeProposals.preview(crafted.id, "zh-CN");
    expect(deletion.preview.record).toMatchObject({ recordId: "rec2", title: "订单导出", code: null });
  });

  it("点按者没登录 / 要重新登录：报 Lark 的错误码（界面引导登录），不记决定、不代为执行（R12）；云端没记上决定时如实告诉界面", async () => {
    const h = await harness({ items: [itemOf({ id: "item-1", number: 12 })], kind: "signed_out" });
    const proposal = await proposed(h);
    await expect(h.changeProposals.apply(proposal.id, "zh-CN")).rejects.toMatchObject({ code: "LARK_NOT_LOGGED_IN" });
    await expect(h.changeProposals.preview(proposal.id, "zh-CN")).rejects.toMatchObject({ code: "LARK_NOT_LOGGED_IN" });
    h.setKind("needs_relogin");
    await expect(h.changeProposals.apply(proposal.id, "zh-CN")).rejects.toMatchObject({ code: "LARK_NEEDS_RELOGIN" });
    h.setKind("no_app");
    await expect(h.changeProposals.apply(proposal.id, "zh-CN")).rejects.toMatchObject({ code: "LARK_NOT_CONFIGURED" });
    expect(h.remote.decideChangeProposal).not.toHaveBeenCalled();
    expect(h.fake.requests.filter((request) => request.path.includes("/bitable/"))).toEqual([]);

    h.setKind("signed_in");
    h.remote.decideChangeProposal.mockRejectedValueOnce(new Error("cloud down"));
    const unrecorded = await h.changeProposals.apply(proposal.id, "zh-CN");
    expect(unrecorded).toEqual({ outcome: "applied", proposal: null, recorded: false });
  });

  it("本机端点：预览、执行交给服务（按请求语言）；列表、单条、决定一比一转发到云端", async () => {
    const preview = vi.fn(async () => ({ preview: { operation: "update", record: { recordId: "rec1", title: "", code: null }, fields: [], identity: null }, problems: [], renamed: [] }));
    const apply = vi.fn(async () => ({ outcome: "applied", proposal: null, recorded: false }));
    const forward = vi.fn(async (input: { method: string; path: string; body?: unknown }) => ({ status: 200, body: { forwarded: input.path, body: input.body ?? null } }));
    const context = createMinimalHttpContext(new FakeRuntime(), { changeProposals: { service: { preview, apply } as never, remote: { forward } as never } });
    cleanups.push(() => context.close());
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "x-suduo-locale": "en" };
    expect((await context.server.inject({ method: "GET", url: "/api/v2/change-proposals/p-1/preview", headers })).statusCode).toBe(200);
    expect(preview).toHaveBeenCalledWith("p-1", "en");
    expect((await context.server.inject({ method: "POST", url: "/api/v2/change-proposals/p-1/apply", headers })).json()).toEqual({ outcome: "applied", proposal: null, recorded: false });
    expect(apply).toHaveBeenCalledWith("p-1", "en");
    expect((await context.server.inject({ method: "GET", url: "/api/v2/rooms/r-1/change-proposals", headers })).json()).toEqual({ forwarded: "/v2/rooms/r-1/change-proposals", body: null });
    expect((await context.server.inject({ method: "GET", url: "/api/v2/change-proposals/p-1", headers })).json()).toMatchObject({ forwarded: "/v2/change-proposals/p-1" });
    expect((await context.server.inject({ method: "POST", url: "/api/v2/change-proposals/p-1/decisions", headers, payload: { decision: "dismissed" } })).json()).toEqual({
      forwarded: "/v2/change-proposals/p-1/decisions",
      body: { decision: "dismissed" },
    });
    // 浏览器只能记「不用了」（X7 复核 L1）：带来的 Lark 账号、结果不转发；「已写入」「写入失败」只由本机的 apply 记。
    forward.mockClear();
    expect(
      (await context.server.inject({ method: "POST", url: "/api/v2/change-proposals/p-1/decisions", headers, payload: { decision: "dismissed", larkUser: { openId: "ou_x", name: "X" } } })).json(),
    ).toEqual({ forwarded: "/v2/change-proposals/p-1/decisions", body: { decision: "dismissed" } });
    for (const decision of ["applied", "failed", "bogus"]) {
      const response = await context.server.inject({
        method: "POST",
        url: "/api/v2/change-proposals/p-1/decisions",
        headers,
        payload: { decision, larkUser: { openId: "ou_x", name: "X" }, result: { recordId: "rec1" } },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
      expect(response.json().error.message).not.toMatch(/[\u4e00-\u9fff]/u);
    }
    expect(forward).toHaveBeenCalledTimes(1);
  });
});
