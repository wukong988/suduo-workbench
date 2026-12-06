import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  JsonValue,
  RuntimeEventDraft,
  SessionDto,
  SessionMembersDto,
  StartThreadInput,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import { DelegationService } from "../src/application/collab/delegation-service.js";
import { SessionMembersService } from "../src/application/collab/session-members-service.js";
import { EventBroker } from "../src/application/event-broker.js";
import { messagesFor } from "../src/i18n/messages/index.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { stableClientTurnId } from "../src/application/message-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { DelegationRepository } from "../src/infrastructure/db/repositories/delegation-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const AGENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  agy: "AGY",
};

function setup() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const delegations = new DelegationRepository(database);
  const broker = new EventBroker();
  const ledger = new EventLedger(database, events, approvals, broker);
  const project = projects.create({ name: "p", rootPath: "/tmp/suduo-members", rootPathKey: "/tmp/suduo-members" });

  let seq = 0;
  const append = (sessionId: string, type: string, payload: JsonValue, options: { turnId?: string; ts?: number } = {}) => {
    seq += 1;
    return ledger.append({
      sessionId,
      sessionThreadId: null,
      event: {
        source: "runtime:test",
        type,
        payload,
        threadRef: { runtimeId: "test", runtimeKind: "codex", threadId: `thread-${sessionId}` },
        turnRef: options.turnId === undefined ? null : { threadId: `thread-${sessionId}`, turnId: options.turnId },
        ts: options.ts ?? 1_000 + seq,
        dedupeKey: `members:${String(seq)}`,
      },
    });
  };

  let clock = 2_000;
  const delegationService = new DelegationService({
    delegations,
    sessions,
    threads: { getPrimary: (sessionId) => ({ id: `binding-${sessionId}`, threadRef: { runtimeId: "r", runtimeKind: "codex", threadId: `t-${sessionId}` } }) as never },
    approvals,
    ledger,
    broker,
    messages: {
      send: async () => ({ turnRef: { turnId: "turn-x" } }),
    },
    clientTurnId: stableClientTurnId,
    mergesIntoRunningTurn: () => false,
    interrupt: async () => undefined,
    scheduler: { sessionRunning: () => false, cancel: () => true, queuePosition: () => null },
    rounds: () => [],
    humanMessages: (sessionId) => events.countHumanMessages(sessionId),
    createChild: async ({ parent, agentId, task }) => {
      const child = sessions.create({
        projectId: parent.projectId,
        title: task,
        state: "active",
        agentId,
        graph: { parentSessionId: parent.id, rootSessionId: parent.id, relation: "delegate" },
      });
      return { id: child.id } as SessionDto;
    },
    agentProblem: () => null,
    agentName: (agentId) => AGENT_NAMES[agentId] ?? agentId,
    now: () => (clock += 10),
    log: () => undefined,
  });

  const members = new SessionMembersService({
    sessions,
    delegations: delegationService,
    events,
    approvals,
    agentName: (agentId) => AGENT_NAMES[agentId] ?? agentId,
  });

  return { database, project, sessions, threads, events, approvals, delegations, ledger, delegationService, members, append };
}

describe("EventRepository.latestUsage", () => {
  it("批量取每个会话最后一条 usage.updated，窗口缺失或非正数记为 null，无用量不出现在结果里", () => {
    const context = setup();
    const s1 = context.sessions.create({ projectId: context.project.id, title: "s1", state: "active" });
    const s2 = context.sessions.create({ projectId: context.project.id, title: "s2", state: "active" });
    const s3 = context.sessions.create({ projectId: context.project.id, title: "s3", state: "active" });
    const s4 = context.sessions.create({ projectId: context.project.id, title: "s4", state: "active" });

    context.append(s1.id, "usage.updated", { tokenUsage: { last: { totalTokens: 1_200 }, modelContextWindow: 200_000 } });
    context.append(s1.id, "usage.updated", { tokenUsage: { last: { totalTokens: 3_400 }, modelContextWindow: 200_000 } });
    // 窗口缺失 / 非正数都记为 null。
    context.append(s2.id, "usage.updated", { tokenUsage: { last: { totalTokens: 850 } } });
    context.append(s3.id, "usage.updated", { tokenUsage: { last: { totalTokens: 500 }, modelContextWindow: 0 } });

    expect(context.events.latestUsage([])).toEqual(new Map());
    const result = context.events.latestUsage([s1.id, s2.id, s3.id, s4.id, s1.id]);
    expect(result.get(s1.id)).toEqual({ usedTokens: 3_400, contextWindow: 200_000 });
    expect(result.get(s2.id)).toEqual({ usedTokens: 850, contextWindow: null });
    expect(result.get(s3.id)).toEqual({ usedTokens: 500, contextWindow: null });
    expect(result.has(s4.id)).toBe(false);
  });
});

describe("SessionMembersService", () => {
  it("传主理会话 id 和传它的委派子会话 id 返回同一组；workers 按先 workerAgentIds 再其余按首次委派排序，任务新的在前", () => {
    const context = setup();
    const lead = context.sessions.create({
      projectId: context.project.id,
      title: "重构成员栏",
      state: "active",
      agentId: "claude-code",
      model: "claude-opus-4",
    });
    context.sessions.setWorkMode(lead.id, "lead", ["agy", "codex"]);

    const childAgy1 = context.sessions.create({
      projectId: context.project.id,
      title: "子任务 1",
      state: "active",
      agentId: "agy",
      graph: { parentSessionId: lead.id, rootSessionId: lead.id, relation: "delegate" },
    });
    const childGemini = context.sessions.create({
      projectId: context.project.id,
      title: "子任务 2",
      state: "active",
      agentId: "gemini",
      graph: { parentSessionId: lead.id, rootSessionId: lead.id, relation: "delegate" },
    });
    const childAgy2 = context.sessions.create({
      projectId: context.project.id,
      title: "子任务 3",
      state: "active",
      agentId: "agy",
      graph: { parentSessionId: lead.id, rootSessionId: lead.id, relation: "delegate" },
    });

    // 委派顺序：agy (旧) -> gemini (不在 workerAgentIds) -> agy (新)；codex 在 workerAgentIds 里但没派过。
    const d1 = context.delegations.create({ parentSessionId: lead.id, agentId: "agy", task: "先做契约", origin: "agent", autoHandback: true, modelKey: "gemini-2.5-flash", now: 100 });
    context.delegations.update(d1.id, { childSessionId: childAgy1.id, status: "completed", finishedAt: 120 }, 120);

    const d2 = context.delegations.create({ parentSessionId: lead.id, agentId: "gemini", task: "查文档", origin: "agent", autoHandback: true, modelKey: "gemini-2.5-pro", now: 200 });
    context.delegations.update(d2.id, { childSessionId: childGemini.id, status: "running" }, 205);

    const d3 = context.delegations.create({ parentSessionId: lead.id, agentId: "agy", task: "再做服务", origin: "agent", autoHandback: true, modelKey: "gemini-2.5-pro", now: 300 });
    context.delegations.update(d3.id, { childSessionId: childAgy2.id, status: "running" }, 305);

    // 主理运行中 + 有审批 + 当前步骤 + 上下文用量
    context.append(lead.id, "turn.started", {}, { turnId: "lead-t1", ts: 400 });
    context.append(lead.id, "item.started", { item: { type: "commandExecution", id: "cmd-1", command: "pnpm typecheck" } }, { turnId: "lead-t1", ts: 401 });
    context.append(lead.id, "usage.updated", { tokenUsage: { last: { totalTokens: 12_000 }, modelContextWindow: 200_000 } }, { ts: 402 });
    const leadThread = context.threads.attach({ sessionId: lead.id, threadRef: { runtimeId: "test", runtimeKind: "codex", threadId: `thread-${lead.id}` } });
    context.ledger.appendApprovalRequested({
      sessionId: lead.id,
      sessionThreadId: leadThread.id,
      kind: "command",
      runtimeConnectionId: "c1",
      runtimeRequestId: "r1",
      runtimeApprovalRef: "a1",
      event: {
        source: "runtime:test",
        type: "approval.requested",
        payload: { kind: "command", approvalRef: "a1", request: {} },
        threadRef: leadThread.threadRef,
        turnRef: { threadId: leadThread.threadRef.threadId, turnId: "lead-t1" },
        ts: 403,
        dedupeKey: "members:approval:1",
      },
    });

    // 子会话运行态与用量：childAgy2 正在跑、有窗口；childAgy1 已结束、无窗口
    context.append(childAgy1.id, "turn.started", {}, { turnId: "c1-t1", ts: 110 });
    context.append(childAgy1.id, "turn.completed", { turn: { id: "c1-t1", status: "completed" } }, { turnId: "c1-t1", ts: 119 });
    context.append(childAgy1.id, "usage.updated", { tokenUsage: { last: { totalTokens: 4_000 } } }, { ts: 118 });
    context.append(childAgy2.id, "turn.started", {}, { turnId: "c2-t1", ts: 306 });
    context.append(childAgy2.id, "usage.updated", { tokenUsage: { last: { totalTokens: 9_500 }, modelContextWindow: 128_000 } }, { ts: 307 });

    const fromLead = context.members.get(lead.id, "zh-CN");
    const fromChild = context.members.get(childAgy2.id, "zh-CN");
    expect(fromChild).toEqual(fromLead);

    expect(fromLead.lead).toEqual({
      sessionId: lead.id,
      title: "重构成员栏",
      agentId: "claude-code",
      agentName: "Claude Code",
      model: "claude-opus-4",
      workMode: "lead",
      running: true,
      pendingApprovals: 1,
      activity: "运行命令：pnpm typecheck",
      contextUsage: { usedTokens: 12_000, contextWindow: 200_000 },
    });
    expect(fromLead.delegationCount).toBe(3);
    expect(fromLead.workers.map((worker) => worker.agentId)).toEqual(["agy", "codex", "gemini"]);

    const [agy, codex, gemini] = fromLead.workers;
    expect(agy).toMatchObject({ agentId: "agy", agentName: "AGY", modelKey: "gemini-2.5-pro" });
    expect(agy!.tasks.map((task) => task.delegation.id)).toEqual([d3.id, d1.id]);
    expect(agy!.tasks[0]).toMatchObject({ running: true, contextUsage: { usedTokens: 9_500, contextWindow: 128_000 } });
    expect(agy!.tasks[1]).toMatchObject({ running: false, contextUsage: { usedTokens: 4_000, contextWindow: null } });

    expect(codex).toEqual({ agentId: "codex", agentName: "Codex", modelKey: null, tasks: [] });
    expect(gemini).toMatchObject({ agentId: "gemini", agentName: "Gemini CLI", modelKey: "gemini-2.5-pro" });
    expect(gemini!.tasks).toHaveLength(1);
    expect(gemini!.tasks[0]).toMatchObject({ running: false, contextUsage: null });

    // 删除子会话后：running 为 false、contextUsage 为 null、delegation.childSessionId 为 null。
    context.sessions.updateState(childAgy2.id, context.sessions.getById(childAgy2.id)!.version, "deleted");
    const afterDelete = context.members.get(lead.id, "zh-CN");
    expect(afterDelete.workers[0]!.tasks[0]).toMatchObject({
      running: false,
      contextUsage: null,
      delegation: { id: d3.id, childSessionId: null },
    });
  });

  it("没委派也没分工时照常返回空 workers；会话不存在或已删除返回 404", () => {
    const context = setup();
    const solo = context.sessions.create({ projectId: context.project.id, title: "单独会话", state: "active", agentId: "codex" });
    expect(context.members.get(solo.id, "zh-CN")).toEqual({
      lead: {
        sessionId: solo.id,
        title: "单独会话",
        agentId: "codex",
        agentName: "Codex",
        model: null,
        workMode: "solo",
        running: false,
        pendingApprovals: 0,
        activity: null,
        contextUsage: null,
      },
      workers: [],
      delegationCount: 0,
    });

    expect(() => context.members.get("missing-id", "zh-CN")).toThrowError(expect.objectContaining({ statusCode: 404, code: "NOT_FOUND" }));
    context.sessions.updateState(solo.id, solo.version, "deleted");
    expect(() => context.members.get(solo.id, "zh-CN")).toThrowError(expect.objectContaining({ statusCode: 404, code: "NOT_FOUND" }));
  });

  it("只删了上级会话、委派子会话还在：以子会话自己为入口返回，不报 404，也不指向已删除的上级", () => {
    const context = setup();
    const lead = context.sessions.create({ projectId: context.project.id, title: "主理", state: "active", agentId: "claude-code" });
    context.sessions.setWorkMode(lead.id, "lead", ["agy"]);
    const child = context.sessions.create({
      projectId: context.project.id,
      title: "留下来的子任务",
      state: "active",
      agentId: "agy",
      graph: { parentSessionId: lead.id, rootSessionId: lead.id, relation: "delegate" },
    });
    const delegation = context.delegations.create({ parentSessionId: lead.id, agentId: "agy", task: "留下来的子任务", origin: "agent", autoHandback: true, modelKey: "gemini-4-neon", now: 100 });
    context.delegations.update(delegation.id, { childSessionId: child.id, status: "completed", finishedAt: 120 }, 120);
    context.sessions.updateState(lead.id, context.sessions.getById(lead.id)!.version, "deleted");

    const members = context.members.get(child.id, "zh-CN");
    expect(members.lead).toMatchObject({ sessionId: child.id, title: "留下来的子任务", agentId: "agy", workMode: "solo" });
    expect(members.workers).toEqual([]);
    expect(members.delegationCount).toBe(0);
  });

  it("分工里勾过、后来被拿掉的 Agent（如 Gemini CLI）：没派过任务不占卡片，派过的照旧列出（成员栏二期）", () => {
    const context = setup();
    const lead = context.sessions.create({ projectId: context.project.id, title: "主理", state: "active", agentId: "claude-code" });
    context.sessions.setWorkMode(lead.id, "lead", ["gemini", "agy"]);
    expect(context.members.get(lead.id, "zh-CN").workers.map((worker) => worker.agentId)).toEqual(["agy"]);
    context.delegations.create({ parentSessionId: lead.id, agentId: "gemini", task: "老任务", origin: "agent", autoHandback: true, now: 100 });
    expect(context.members.get(lead.id, "zh-CN").workers.map((worker) => worker.agentId)).toEqual(["agy", "gemini"]);
  });

  it("countHumanMessages 只数人自己发的消息，SuDuo 代发的（带 notice）不算（成员栏二期 R8）", () => {
    const context = setup();
    const child = context.sessions.create({ projectId: context.project.id, title: "子", state: "active", agentId: "agy" });
    context.append(child.id, "message.submitted", { content: [], notice: { kind: "delegation_message", delegationId: "d1", first: true } });
    expect(context.events.countHumanMessages(child.id)).toBe(0);
    context.append(child.id, "message.submitted", { content: [] });
    context.append(child.id, "message.submitted", { content: [] });
    expect(context.events.countHumanMessages(child.id)).toBe(2);
  });

  it("交回正文：人在子会话里插过话时最前面写明条数，没插话时不写（成员栏二期 R8）", () => {
    const context = setup();
    const lead = context.sessions.create({ projectId: context.project.id, title: "主理", state: "active", agentId: "claude-code" });
    const child = context.sessions.create({ projectId: context.project.id, title: "子", state: "active", agentId: "agy", graph: { parentSessionId: lead.id, rootSessionId: lead.id, relation: "delegate" } });
    const created = context.delegations.create({ parentSessionId: lead.id, agentId: "agy", task: "改样式", origin: "agent", autoHandback: true, now: 100 });
    const record = context.delegations.update(created.id, { childSessionId: child.id, status: "completed", finishedAt: 200 }, 200);
    const zh = messagesFor("zh-CN");
    context.append(child.id, "message.submitted", { content: [], notice: { kind: "delegation_message", delegationId: record.id, first: true } });
    expect(context.delegationService.resultText(record, zh)).not.toContain("用户在子会话里自己发过");
    context.append(child.id, "message.submitted", { content: [] });
    expect(context.delegationService.resultText(record, zh).split("\n")[0]).toContain("用户在子会话里自己发过 1 条消息");
    expect(context.delegationService.resultText(record, messagesFor("en")).split("\n")[0]).toContain("the user sent 1 message directly");
  });

  it("没派过任务的执行 Agent 用 profiles 当前在用模型兜底；取不到或为 unknown / cli: 时照旧返回 null", () => {
    const context = setup();
    const lead = context.sessions.create({
      projectId: context.project.id,
      title: "空闲成员兜底模型",
      state: "active",
      agentId: "claude-code",
      model: "claude-opus-4-6",
    });
    context.sessions.setWorkMode(lead.id, "lead", ["agy", "codex", "cursor"]);

    const d1 = context.delegations.create({
      parentSessionId: lead.id,
      agentId: "agy",
      task: "已派任务",
      origin: "agent",
      autoHandback: true,
      modelKey: "gemini-4-neon",
      now: 100,
    });
    context.delegations.update(d1.id, { status: "running" }, 105);

    const modelByAgent: Record<string, { modelKey: string; effort: string | null; version: string | null }> = {
      agy: { modelKey: "gemini-other", effort: null, version: null },
      codex: { modelKey: "gpt-5.3-codex", effort: "high", version: "0.159.2" },
      cursor: { modelKey: "cli:1.2.3", effort: null, version: "1.2.3" },
    };
    const membersWithProfiles = new SessionMembersService({
      sessions: context.sessions,
      delegations: context.delegationService,
      events: context.events,
      approvals: context.approvals,
      agentName: (agentId) => AGENT_NAMES[agentId] ?? agentId,
      profiles: {
        modelKey: (agentId) => modelByAgent[agentId] ?? { modelKey: "unknown", effort: null, version: null },
      },
    });

    const result = membersWithProfiles.get(lead.id, "zh-CN");
    // 有委派记录的 agy 以委派模型为准，不被 profiles 覆盖。
    expect(result.workers[0]).toMatchObject({ agentId: "agy", modelKey: "gemini-4-neon" });
    // 没派过任务的 codex 用 profiles 当前模型兜底。
    expect(result.workers[1]).toEqual({ agentId: "codex", agentName: "Codex", modelKey: "gpt-5.3-codex", tasks: [] });
    // profiles 返回 cli: 版本占位时视为未取到，返回 null。
    expect(result.workers[2]).toEqual({ agentId: "cursor", agentName: "cursor", modelKey: null, tasks: [] });

    // profiles 返回 unknown 时也返回 null。
    modelByAgent["codex"] = { modelKey: "unknown", effort: null, version: null };
    const resultUnknown = membersWithProfiles.get(lead.id, "zh-CN");
    expect(resultUnknown.workers[1]).toEqual({ agentId: "codex", agentName: "Codex", modelKey: null, tasks: [] });
  });
});

class DummyRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    const thread = { threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: `t-${input.sessionId}` }, role: "primary", metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(): Promise<StartTurnResult> { throw new Error("unused"); }
  async approve(): Promise<ApproveResult> { return { acknowledged: true }; }
  async interrupt(): Promise<void> { return undefined; }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> { yield* []; }
}

describe("GET /api/v1/sessions/:sessionId/members", () => {
  it("主理与委派子会话都返回 200 且内容一致；不存在返回 404", async () => {
    const setupCtx = setup();
    const http = createMinimalHttpContext(new DummyRuntime(), {
      sessionMembers: setupCtx.members,
    });
    closers.push(() => http.close());

    const lead = setupCtx.sessions.create({ projectId: setupCtx.project.id, title: "HTTP 主理", state: "active", agentId: "claude-code" });
    const child = setupCtx.sessions.create({
      projectId: setupCtx.project.id,
      title: "HTTP 子会话",
      state: "active",
      agentId: "codex",
      graph: { parentSessionId: lead.id, rootSessionId: lead.id, relation: "delegate" },
    });
    const d = setupCtx.delegations.create({ parentSessionId: lead.id, agentId: "codex", task: "补测试", origin: "agent", autoHandback: true, modelKey: "gpt-5", now: 100 });
    setupCtx.delegations.update(d.id, { childSessionId: child.id, status: "running" }, 101);

    const host = "127.0.0.1:8787";
    const fromLead = await http.server.inject({ method: "GET", url: `/api/v1/sessions/${lead.id}/members`, headers: { host } });
    const fromChild = await http.server.inject({ method: "GET", url: `/api/v1/sessions/${child.id}/members`, headers: { host } });
    expect(fromLead.statusCode).toBe(200);
    expect(fromChild.statusCode).toBe(200);
    expect(fromChild.json<SessionMembersDto>()).toEqual(fromLead.json<SessionMembersDto>());
    expect(fromLead.json<SessionMembersDto>()).toMatchObject({
      lead: { sessionId: lead.id, title: "HTTP 主理", agentId: "claude-code", agentName: "Claude Code" },
      delegationCount: 1,
      workers: [{ agentId: "codex", agentName: "Codex", modelKey: "gpt-5" }],
    });

    const missing = await http.server.inject({ method: "GET", url: "/api/v1/sessions/no-such-session/members", headers: { host } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
