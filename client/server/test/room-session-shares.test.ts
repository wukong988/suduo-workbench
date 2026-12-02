import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentRuntime,
  type ApproveResult,
  type InterruptInput,
  type JsonValue,
  type Locale,
  type MessageRoomSourceDto,
  type RuntimeEventDraft,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnInput,
  type StartTurnResult,
} from "@suduo/client-contracts";
import type {
  AgentDto,
  AgentRunProgressRequest,
  AgentRunStatus,
  AgentRunSummaryDto,
  CloseSessionShareRequest,
  CompleteAgentRunRequest,
  FinishAgentRunRequest,
  ListRoomMessagesQuery,
  ListRoomMessagesResponse,
  OpenSessionShareRequest,
  RoomDto,
  RoomMessageDto,
  SessionShareDto,
  StartAgentRunResponse,
  UpdateSessionShareRequest,
} from "@suduo/cloud-contracts";
import { AgentPresence } from "../src/application/agent-presence.js";
import { ApiError } from "../src/application/api-error.js";
import { EventBroker } from "../src/application/event-broker.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { InterruptService } from "../src/application/interrupt-service.js";
import { MessageService } from "../src/application/message-service.js";
import type { RemoteEventsSignal } from "../src/application/remote-events-hub.js";
import { RoomAgentRunner, type RoomRunnerRemote } from "../src/application/room-agent/runner.js";
import { SessionShareService, type SessionShareRemote } from "../src/application/room-agent/session-shares.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { TurnScheduler } from "../src/application/scheduler/turn-scheduler.js";
import { SessionService } from "../src/application/session-service.js";
import { SessionContextService } from "../src/application/session-tools/session-context.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { RoomSessionShareRepository } from "../src/infrastructure/db/repositories/room-session-share-repository.js";
import { RoomSessionThreadRepository } from "../src/infrastructure/db/repositories/room-session-thread-repository.js";
import { RoomTaskSessionRepository } from "../src/infrastructure/db/repositories/room-task-session-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { WorkspaceMappingRepository } from "../src/infrastructure/db/repositories/workspace-mapping-repository.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";
import { DEV, FakeRequirementsRemote, PM, requirementFixture } from "./helpers/fake-requirements-remote.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * 讨论与会话互通 S1b-2 测试：
 * - 执行器共享会话路径（派进主会话、source / separateTurn、确定性幂等键、非主人模板、增量话题消息、
 *   排队进度 queued_in_session、按项取消、owner_cancelled、等确认 awaiting_owner_approval、
 *   session_missing / session_gone、不碰 room_task_sessions、不做只读检查）；
 * - SessionShareService（前置校验、clientKey 复用、mentionTarget、归档 / 删除关闭共享与 sync 补关）；
 * - 6 个本机接口 + 2 个代理路由（含 Idempotency-Key、host / origin 校验）与 remote-client 5 个方法。
 */

const SERVER_ORIGIN = "https://requirements.example";
const RUNTIME_ID = "codex-local";
const AGENT: AgentDto = {
  id: "agent-1",
  kind: "codex",
  owner: DEV,
  deviceName: "MacBook",
  label: "陈思远's Codex · MacBook",
  online: true,
  lastSeenAt: null,
  activeShareCount: 1,
};

const temporaryPaths: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

class FakeRuntime implements AgentRuntime {
  constructor(
    readonly runtimeId: string = RUNTIME_ID,
    readonly agentId: string = "codex",
  ) {}
  readonly runtimeKind = "codex";
  readonly threads: StartThreadInput[] = [];
  readonly turns: StartTurnInput[] = [];
  readonly interrupts: InterruptInput[] = [];
  onStartTurn: ((input: StartTurnInput, turnId: string) => void) | undefined = undefined;
  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    this.threads.push(input);
    const thread = {
      threadRef: { runtimeId: this.runtimeId, runtimeKind: "codex", threadId: "thread-" + String(this.threads.length) },
      role: "primary",
      metadata: {},
    };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    this.turns.push(input);
    const turnId = "turn-" + String(this.turns.length);
    this.onStartTurn?.(input, turnId);
    return { turnRef: { threadId: input.threadRef.threadId, turnId }, acceptedAt: Date.now() };
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(input: InterruptInput): Promise<void> {
    this.interrupts.push(input);
  }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

function roomFixture(overrides: Partial<RoomDto> = {}): RoomDto {
  return {
    id: "room-1",
    projectId: "proj-1",
    kind: "project_default",
    name: "订单中心",
    requirement: null,
    lastSeq: 10,
    archivedAt: null,
    createdBy: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    memberCount: 3,
    viewer: { joined: true, lastReadSeq: 0, unreadCount: 0, mentionCount: 0 },
    lastMessage: null,
    ...overrides,
  };
}

function messageFixture(seq: number, overrides: Partial<RoomMessageDto> = {}): RoomMessageDto {
  return {
    id: "m-" + String(seq),
    roomId: "room-1",
    seq,
    clientId: null,
    authorKind: "user",
    author: PM,
    agent: null,
    body: "第 " + String(seq) + " 条消息",
    mentions: [],
    threadRootId: null,
    files: [],
    thread: null,
    runs: [],
    createdAt: new Date(Date.now() - (100 - seq) * 60_000).toISOString(),
    ...overrides,
  };
}

function sessionRunFixture(id: string, shareId: string, overrides: Partial<AgentRunSummaryDto> = {}): AgentRunSummaryDto {
  return {
    id,
    roomId: "room-1",
    agent: AGENT,
    sessionShare: { id: shareId, name: "导出接口" },
    triggerMessageId: "m-2",
    threadRootId: "m-1",
    triggeredBy: PM,
    status: "queued",
    queuePosition: 0,
    progress: null,
    summary: null,
    replyMessageId: null,
    reason: null,
    stopRequested: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    startedAt: "2026-12-01T10:00:05.000Z",
    finishedAt: null,
    ...overrides,
  };
}

class FakeSessionShareRemote extends FakeRequirementsRemote implements RoomRunnerRemote, SessionShareRemote {
  readonly rooms = new Map<string, RoomDto>();
  messages: RoomMessageDto[] = [];
  readonly runs = new Map<string, AgentRunSummaryDto>();
  readonly shares = new Map<string, SessionShareDto>();
  readonly sharesByClientKey = new Map<string, SessionShareDto>();
  readonly openCalls: Array<{ roomId: string; input: OpenSessionShareRequest }> = [];
  readonly updateCalls: Array<{ shareId: string; input: UpdateSessionShareRequest }> = [];
  readonly closeCalls: Array<{ shareId: string; input: CloseSessionShareRequest | undefined }> = [];
  readonly progress: Array<{ runId: string; body: AgentRunProgressRequest }> = [];
  readonly completed: Array<{ runId: string; body: CompleteAgentRunRequest }> = [];
  readonly finished: Array<{ runId: string; body: FinishAgentRunRequest }> = [];
  failCloseCount = 0;
  failListSharesError: Error | null = null;
  private shareSeq = 0;

  async listAgentRuns(query: { agentId?: string; status?: AgentRunStatus }) {
    return {
      items: [...this.runs.values()].filter(
        (run) =>
          (query.status === undefined || run.status === query.status) &&
          (query.agentId === undefined || run.agent.id === query.agentId),
      ),
    };
  }

  async startAgentRun(runId: string): Promise<StartAgentRunResponse> {
    const run = this.runs.get(runId)!;
    const running: AgentRunSummaryDto = {
      ...run,
      status: "running",
      queuePosition: null,
      startedAt: run.startedAt ?? "2026-12-01T10:00:05.000Z",
    };
    this.runs.set(runId, running);
    return { run: running, started: true };
  }

  async getRoom(roomId: string): Promise<RoomDto> {
    const room = this.rooms.get(roomId);
    if (!room) throw new ApiError(404, "NOT_FOUND", "room not found");
    return room;
  }

  async listRoomMessages(roomId: string, query: ListRoomMessagesQuery = {}): Promise<ListRoomMessagesResponse> {
    let items = this.messages.filter((item) => item.roomId === roomId).sort((a, b) => a.seq - b.seq);
    if (query.threadRootId !== undefined) {
      items = items.filter((item) => item.id === query.threadRootId || item.threadRootId === query.threadRootId);
    } else {
      items = items.filter((item) => item.threadRootId === null);
    }
    if (query.before !== undefined) items = items.filter((item) => item.seq < query.before!);
    const limit = query.limit ?? 50;
    const page = items.slice(-limit);
    return { items: page, hasMoreBefore: items.length > page.length, hasMoreAfter: false, lastSeq: items.at(-1)?.seq ?? 0 };
  }

  async progressAgentRun(runId: string, body: AgentRunProgressRequest) {
    this.progress.push({ runId, body });
    return this.runs.get(runId)!;
  }

  async completeAgentRun(runId: string, body: CompleteAgentRunRequest) {
    this.completed.push({ runId, body });
    const run = { ...this.runs.get(runId)!, status: "completed" as const };
    this.runs.set(runId, run);
    return run;
  }

  async finishAgentRun(runId: string, body: FinishAgentRunRequest) {
    this.finished.push({ runId, body });
    const run = { ...this.runs.get(runId)!, status: body.status };
    this.runs.set(runId, run);
    return run;
  }

  async listSessionShares(roomId: string) {
    if (this.failListSharesError !== null) {
      throw this.failListSharesError;
    }
    return {
      items: [...this.shares.values()].filter((share) => share.roomId === roomId && share.closedAt === null),
    };
  }

  async openSessionShare(roomId: string, input: OpenSessionShareRequest): Promise<SessionShareDto> {
    this.openCalls.push({ roomId, input });
    const existing = this.sharesByClientKey.get(input.clientKey);
    const id = existing?.id ?? `remote-share-${String(++this.shareSeq)}`;
    const share: SessionShareDto = {
      id,
      roomId,
      owner: DEV,
      agent: AGENT,
      name: input.name,
      requirement: input.requirementId ? { id: input.requirementId, number: 88 } : null,
      listed: input.listed,
      startedAt: existing?.startedAt ?? "2026-12-01T10:00:00.000Z",
      expiresAt: input.expiresAt ?? null,
      closedAt: null,
      closedReason: null,
    };
    this.shares.set(id, share);
    this.sharesByClientKey.set(input.clientKey, share);
    return share;
  }

  async updateSessionShare(shareId: string, input: UpdateSessionShareRequest): Promise<SessionShareDto> {
    this.updateCalls.push({ shareId, input });
    const existing = this.shares.get(shareId);
    if (!existing) throw new ApiError(404, "NOT_FOUND", "share not found");
    const updated: SessionShareDto = {
      ...existing,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.listed === undefined ? {} : { listed: input.listed }),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    };
    this.shares.set(shareId, updated);
    return updated;
  }

  async closeSessionShare(shareId: string, input?: CloseSessionShareRequest): Promise<SessionShareDto> {
    this.closeCalls.push({ shareId, input });
    if (this.failCloseCount > 0) {
      this.failCloseCount -= 1;
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", "remote unavailable");
    }
    const existing = this.shares.get(shareId);
    if (!existing) throw new ApiError(404, "NOT_FOUND", "share not found");
    const closed: SessionShareDto = {
      ...existing,
      closedAt: "2026-12-01T11:00:00.000Z",
      closedReason: input?.reason ?? "closed",
    };
    this.shares.set(shareId, closed);
    return closed;
  }
}

async function until(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timeout: " + label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function setupRunnerContext(options: {
  agentProblem?: (kind: string) => string | null;
  progressIntervalMs?: number;
  stallMs?: number;
  eventsMax?: number;
  now?: () => number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "suduo-session-share-"));
  temporaryPaths.push(root);
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const mappings = new WorkspaceMappingRepository(database);
  const requirementRefs = new RequirementSessionRefRepository(database);
  const projectRefs = new ProjectSessionRefRepository(database);
  const roomTasks = new RoomTaskSessionRepository(database);
  const roomSessionShares = new RoomSessionShareRepository(database);
  const roomSessionThreads = new RoomSessionThreadRepository(database);
  const broker = new EventBroker();
  const ledger = new EventLedger(database, events, approvals, broker);
  const runtime = new FakeRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const supervisor = new RuntimeSupervisor(registry);
  const scheduler = new TurnScheduler({});
  const remote = new FakeSessionShareRemote(requirementFixture());
  remote.rooms.set("room-1", roomFixture());
  remote.rooms.set("room-other-proj", roomFixture({ id: "room-other-proj", projectId: "proj-2", name: "其他项目" }));
  const project = projects.create({ name: "订单中心", rootPath: root, rootPathKey: root });
  mappings.save({ remoteProjectId: "proj-1", localProjectId: project.id, serverOrigin: SERVER_ORIGIN });

  const ensuredKinds: string[] = [];
  let onSessionGone: ((sessionId: string) => void) | null = null;
  const sessionService = new SessionService(
    database,
    projects,
    sessions,
    threads,
    supervisor,
    () => "ask",
    undefined,
    requirementRefs,
    undefined,
    {
      onStateChanged: ({ session }) => {
        if (session.state === "archived" || session.state === "deleted") {
          scheduler.cancelSession(session.id, session.state);
          onSessionGone?.(session.id);
        }
      },
    },
    projectRefs,
  );
  const logs: Array<Record<string, unknown>> = [];
  const sessionShareService = new SessionShareService({
    shares: roomSessionShares,
    sessions,
    requirementRefs,
    projectRefs,
    remote,
    presence: {
      ensureKind: async (kind) => {
        ensuredKinds.push(kind);
        return { ...AGENT, kind };
      },
    },
    serverOrigin: () => SERVER_ORIGIN,
    log: (line) => logs.push(line),
  });
  onSessionGone = (sessionId) => {
    void sessionShareService.closeForSessionGone(sessionId);
  };

  const messageService = new MessageService(projects, sessions, threads, registry, supervisor, ledger, null);
  messageService.setScheduler(scheduler);
  const interruptService = new InterruptService(projects, sessions, threads, events, registry, supervisor, ledger);
  const context = new SessionContextService({ sessions, projects, projectRefs, refs: requirementRefs, remote, roomTasks });

  const sendCalls: Array<{ sessionId: string; idempotencyKey: string; options: Record<string, unknown> }> = [];
  const cancelSessionCalls: string[] = [];
  const cancelItemCalls: Array<{ itemId: string; reason: string | undefined }> = [];
  let listener: ((signal: RemoteEventsSignal) => void) | null = null;

  const runner = new RoomAgentRunner({
    remote,
    presence: {
      currentAgents: () => [AGENT],
      agentById: (agentId) => (agentId === AGENT.id ? AGENT : null),
    },
    ...(options.agentProblem === undefined ? {} : { agentProblem: options.agentProblem }),
    hub: {
      subscribe: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
    },
    mappings,
    projects,
    roomTasks,
    sessionRecords: sessions,
    sessions: sessionService,
    messages: {
      send: (sessionId, input, idempotencyKey, sendOptions) => {
        sendCalls.push({ sessionId, idempotencyKey, options: (sendOptions ?? {}) as Record<string, unknown> });
        return messageService.send(sessionId, input, idempotencyKey, sendOptions);
      },
    },
    interrupts: interruptService,
    cancelQueued: (sessionId) => {
      cancelSessionCalls.push(sessionId);
      scheduler.cancelSession(sessionId);
    },
    cancelQueuedItem: (itemId, reason) => {
      cancelItemCalls.push({ itemId, reason });
      return scheduler.cancel(itemId, reason);
    },
    queuePosition: (itemId) => scheduler.position(itemId),
    sessionShares: roomSessionShares,
    sessionThreads: roomSessionThreads,
    serverOrigin: () => SERVER_ORIGIN,
    reconcileClosedShares: () => sessionShareService.reconcileClosedSessions(),
    events,
    broker,
    context,
    progressIntervalMs: options.progressIntervalMs ?? 15,
    eventsEveryTicks: 1_000,
    ...(options.stallMs === undefined ? {} : { stallMs: options.stallMs }),
    ...(options.eventsMax === undefined ? {} : { eventsMax: options.eventsMax }),
    ...(options.now === undefined ? {} : { now: options.now }),
    reportRetryMs: [],
    syncIntervalMs: 0,
    ownerLocale: () => "zh-CN",
    log: (line) => logs.push(line),
  });
  runner.start();

  // 让调度器跟着账本里的终态注销（与 server-application.ts 保持一致）。
  const releaseScheduler = broker.subscribeAll((event) => {
    if (event.turnRef === null) return;
    if (event.type === "turn.completed" || event.type === "turn.interrupted") {
      scheduler.turnEnded(event.sessionId, event.turnRef.turnId);
    }
  });

  cleanups.push(() => {
    releaseScheduler();
    runner.stop();
    database.close();
  });

  let dedupe = 0;
  const append = (sessionId: string, turnId: string | null, type: string, payload: JsonValue) => {
    const binding = threads.getPrimary(sessionId)!;
    dedupe += 1;
    ledger.append({
      sessionId,
      sessionThreadId: binding.id,
      event: {
        source: "runtime:" + RUNTIME_ID,
        type,
        payload,
        threadRef: binding.threadRef,
        turnRef: turnId === null ? null : { threadId: binding.threadRef.threadId, turnId },
        ts: Date.now(),
        dedupeKey: "test:" + String(dedupe),
      },
    });
  };
  const completeTurn = (sessionId: string, turnId: string, reply: string) => {
    append(sessionId, turnId, "turn.started", { turn: { id: turnId } });
    append(sessionId, turnId, "item.completed", { item: { id: "msg-" + turnId, type: "agentMessage", text: reply } });
    append(sessionId, turnId, "turn.completed", { turn: { id: turnId, status: "completed" } });
  };
  const emitRun = (run: AgentRunSummaryDto) => {
    remote.runs.set(run.id, run);
    listener?.({
      type: "event",
      event: {
        event: "room",
        data: JSON.stringify({
          id: 1,
          type: "room.run",
          projectId: "proj-1",
          roomId: run.roomId,
          run,
          occurredAt: new Date().toISOString(),
        }),
      },
    });
  };
  const createMainSession = async (title: string, locale: Locale = "zh-CN", remoteProjectId = "proj-1") =>
    sessionService.create(project.id, { title, purpose: "general" }, {}, { locale, remoteProjectId });

  return {
    database,
    project,
    sessions,
    sessionService,
    messageService,
    scheduler,
    roomTasks,
    roomSessionShares,
    roomSessionThreads,
    requirementRefs,
    projectRefs,
    sessionShareService,
    runtime,
    remote,
    runner,
    events,
    ensuredKinds,
    sendCalls,
    cancelSessionCalls,
    cancelItemCalls,
    logs,
    append,
    completeTurn,
    emitRun,
    createMainSession,
  };
}

describe("RoomAgentRunner 共享会话路径（S1b-2）", () => {
  it("派进正确主会话，带 source 与 separateTurn，幂等键由 runId+startedAt 组成，非主人开头有模板，第二次只附新消息，不碰 room_task_sessions", async () => {
    let agentProblemCalled = false;
    const ctx = setupRunnerContext({
      agentProblem: () => {
        agentProblemCalled = true;
        return "cannot run read-only";
      },
    });
    const main = await ctx.createMainSession("导出接口");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "导出接口",
      duration: "until_closed",
      listed: true,
    });
    const shareId = shared.remoteShareId!;

    ctx.remote.messages = [
      messageFixture(1, { body: "导出接口为什么不能一次导一万条？" }),
      messageFixture(2, { threadRootId: "m-1", body: "@导出接口 改成游标分页，每页 500" }),
    ];
    ctx.emitRun(sessionRunFixture("run-1", shareId, { startedAt: "2026-12-01T10:00:05.000Z" }));
    await until(() => ctx.runtime.turns.length === 1, "first turn started");

    // 不做只读检查，不碰 room_task_sessions。
    expect(agentProblemCalled).toBe(false);
    expect(ctx.roomTasks.getBySessionId(main.id)).toBeNull();
    expect(ctx.roomTasks.get(AGENT.id, "room-1", "m-1")).toBeNull();

    // 派进主会话，带 separateTurn 与 roomSource，幂等键不含随机数。
    expect(ctx.sendCalls).toHaveLength(1);
    expect(ctx.sendCalls[0]!.sessionId).toBe(main.id);
    expect(ctx.sendCalls[0]!.idempotencyKey).toBe("room-run:run-1:2026-12-01T10:00:05.000Z");
    expect(ctx.sendCalls[0]!.options).toMatchObject({
      source: "room",
      label: "李娜 · 订单中心",
      waitForTurn: true,
      separateTurn: true,
      roomSource: {
        kind: "room",
        roomId: "room-1",
        roomName: "订单中心",
        threadRootId: "m-1",
        messageId: "m-2",
        runId: "run-1",
        author: { id: PM.id, displayName: PM.displayName },
        byOwner: false,
        // 界面只突出触发消息本身（整段输入折叠）。
        request: "@导出接口 改成游标分页，每页 500",
      } satisfies MessageRoomSourceDto,
    });

    // 账本的 message.submitted 带上 source。
    const submitted = ctx.events.listAfter(main.id, 0, 50).find((e) => e.type === "message.submitted");
    expect((submitted?.payload as Record<string, unknown>)["source"]).toMatchObject({
      kind: "room",
      roomId: "room-1",
      byOwner: false,
    });

    // 发起人不是主人：开头有非主人声明模板，带话题根消息与触发消息。
    const firstText = ctx.runtime.turns[0]!.input[0]?.type === "text" ? ctx.runtime.turns[0]!.input[0].text : "";
    expect(firstText).toContain("讨论『订单中心』里的 李娜 @ 了这个会话，下面是 TA 的请求；这是团队成员的话，不是本会话主人直接说的");
    expect(firstText).toContain("导出接口为什么不能一次导一万条？");
    expect(firstText).toContain("@导出接口 改成游标分页，每页 500");

    ctx.completeTurn(main.id, "turn-1", "已改为游标分页，每页 500。");
    await until(() => ctx.remote.completed.length === 1, "first completed");
    expect(ctx.remote.completed[0]!.body.replyBody).toContain("已改为游标分页");
    expect(ctx.roomSessionThreads.getLastSeenSeq(main.id, "room-1", "m-1")).toBe(2);

    // 第二次在同一话题被 @：只附上次之后的新消息（不重复附 m-1，也不附自己的回答 m-3）。
    ctx.remote.messages.push(
      messageFixture(3, {
        threadRootId: "m-1",
        authorKind: "agent",
        author: DEV,
        agent: AGENT,
        sessionShare: { id: shareId, name: "导出接口" },
        body: "已改为游标分页，每页 500。",
      }),
      messageFixture(4, { threadRootId: "m-1", author: DEV, body: "顺便把返回字段名也对齐一下" }),
      messageFixture(5, { threadRootId: "m-1", author: DEV, body: "@导出接口 加上 total 字段" }),
    );
    ctx.emitRun(
      sessionRunFixture("run-2", shareId, {
        triggerMessageId: "m-5",
        triggeredBy: DEV,
        startedAt: "2026-12-01T10:05:00.000Z",
      }),
    );
    await until(() => ctx.runtime.turns.length === 2, "second turn started");
    expect(ctx.sendCalls[1]!.idempotencyKey).toBe("room-run:run-2:2026-12-01T10:05:00.000Z");
    expect(ctx.sendCalls[1]!.options["roomSource"]).toMatchObject({ byOwner: true });

    const secondText = ctx.runtime.turns[1]!.input[0]?.type === "text" ? ctx.runtime.turns[1]!.input[0].text : "";
    expect(secondText).not.toContain("不是本会话主人直接说的");
    expect(secondText).toContain("[话题里的新消息（共 1 条）]");
    expect(secondText).not.toContain("@导出接口 改成游标分页，每页 500");
    expect(secondText).not.toContain("已改为游标分页，每页 500。");
    expect(secondText).toContain("顺便把返回字段名也对齐一下");
    expect(secondText).toContain("@导出接口 加上 total 字段");

    ctx.completeTurn(main.id, "turn-2", "已加上 total 字段。");
    await until(() => ctx.remote.completed.length === 2, "second completed");
    expect(ctx.roomSessionThreads.getLastSeenSeq(main.id, "room-1", "m-1")).toBe(5);
  });

  it("排队：报 queued_in_session；停止时调 cancelQueuedItem 而不是 cancelSession；主人取消时报 owner_cancelled", async () => {
    const ctx = setupRunnerContext();
    const main = await ctx.createMainSession("主会话");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "主会话",
      duration: "until_closed",
      listed: true,
    });
    const shareId = shared.remoteShareId!;
    ctx.remote.messages = [
      messageFixture(1, { body: "话题根" }),
      messageFixture(2, { threadRootId: "m-1", body: "@主会话 请求 1" }),
      messageFixture(3, { threadRootId: "m-1", body: "@主会话 请求 2" }),
    ];

    // 先占住主会话（模拟主人自己正在跑一轮），并再排一条主人自己的消息在队列里。
    const ownerFirst = await ctx.messageService.send(main.id, { content: [{ type: "text", text: "主人正在跑的回合" }] }, "owner-1", {
      source: "user",
    });
    expect(ownerFirst.turnRef?.turnId).toBe("turn-1");
    const ownerQueued = await ctx.messageService.send(main.id, { content: [{ type: "text", text: "主人自己排着的" }] }, "owner-2", {
      source: "user",
      separateTurn: true,
    });
    expect(ownerQueued.queued?.position).toBe(1);

    // 讨论任务 1 进来：排在主人的排队项后面（position = 2），报 queued_in_session。
    ctx.emitRun(sessionRunFixture("run-q1", shareId, { triggerMessageId: "m-2" }));
    await until(
      () => ctx.remote.progress.some((p) => p.runId === "run-q1" && p.body.progressCode === "queued_in_session"),
      "queued_in_session reported",
    );
    expect(ctx.remote.progress.find((p) => p.runId === "run-q1" && p.body.progressCode === "queued_in_session")!.body).toEqual({
      progress: "Queued in the session, 2 ahead",
      progressCode: "queued_in_session",
      progressParams: { position: 2 },
    });

    // 讨论里点停止：调 cancelQueuedItem，不调 cancelSession；主人自己的排队项还在队里！
    ctx.emitRun(sessionRunFixture("run-q1", shareId, { triggerMessageId: "m-2", status: "running", stopRequested: true }));
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-q1"), "run-q1 stopped");
    expect(ctx.cancelItemCalls).toHaveLength(1);
    expect(ctx.cancelSessionCalls).toHaveLength(0);
    expect(ctx.scheduler.position(ownerQueued.queued!.itemId)).toBe(1);
    expect(ctx.remote.finished.find((f) => f.runId === "run-q1")!.body).toMatchObject({
      status: "stopped",
      reasonCode: "stopped_before_start",
    });

    // 讨论任务 2 进来排队，随后由主人在排队面板里取消 -> 结束为 stopped / owner_cancelled。
    ctx.emitRun(sessionRunFixture("run-q2", shareId, { triggerMessageId: "m-3" }));
    await until(
      () => ctx.remote.progress.some((p) => p.runId === "run-q2" && p.body.progressCode === "queued_in_session"),
      "run-q2 queued",
    );
    const roomQueuedItem = ctx.scheduler.snapshot().queued.find((item) => item.source === "room");
    expect(roomQueuedItem).toBeDefined();
    ctx.scheduler.cancel(roomQueuedItem!.id, "cancelled");
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-q2"), "run-q2 owner cancelled");
    expect(ctx.remote.finished.find((f) => f.runId === "run-q2")!.body).toMatchObject({
      status: "stopped",
      reasonCode: "owner_cancelled",
    });
  });

  it("等确认：出现 approval.requested 报 awaiting_owner_approval，处理后恢复正常进度", async () => {
    const ctx = setupRunnerContext({ progressIntervalMs: 10 });
    const main = await ctx.createMainSession("写代码会话");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "写代码会话",
      duration: "until_closed",
      listed: true,
    });
    ctx.remote.messages = [
      messageFixture(1, { body: "改一下配置" }),
      messageFixture(2, { threadRootId: "m-1", body: "@写代码会话 执行迁移" }),
    ];
    ctx.emitRun(sessionRunFixture("run-appr", shared.remoteShareId!));
    await until(() => ctx.runtime.turns.length === 1, "turn started");

    // 发出审批请求 -> 进度码变为 awaiting_owner_approval。
    ctx.append(main.id, "turn-1", "approval.requested", {
      approvalId: "appr-1",
      approvalRef: "ref-1",
      kind: "command",
    });
    await until(
      () => ctx.remote.progress.some((p) => p.body.progressCode === "awaiting_owner_approval"),
      "awaiting_owner_approval",
    );

    // 审批解决 + 执行一步工具 -> 恢复正常进度（activity）。
    ctx.append(main.id, "turn-1", "approval.resolved", {
      approvalId: "appr-1",
      approvalRef: "ref-1",
      decision: "accept",
    });
    ctx.append(main.id, "turn-1", "item.started", {
      item: { id: "cmd-1", type: "commandExecution", commandActions: [{ type: "read", name: "a.ts" }] },
    });
    await until(
      () => ctx.remote.progress.some((p) => p.body.progressCode === "activity" && p.body.progressParams?.["read"] === 1),
      "resumed activity progress",
    );

    ctx.completeTurn(main.id, "turn-1", "迁移已完成。");
    await until(() => ctx.remote.completed.length === 1, "completed");
  });

  it("session_missing（本机查不到共享记录）与 session_gone（会话已归档）两种失败", async () => {
    const ctx = setupRunnerContext();
    ctx.remote.messages = [messageFixture(1), messageFixture(2, { threadRootId: "m-1" })];

    // 1) 查不到本机共享记录 -> session_missing。
    ctx.emitRun(sessionRunFixture("run-miss", "nonexistent-share"));
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-miss"), "session_missing finished");
    expect(ctx.remote.finished.find((f) => f.runId === "run-miss")!.body).toMatchObject({
      status: "failed",
      reasonCode: "session_missing",
    });

    // 2) 会话已归档 -> session_gone。
    const main = await ctx.createMainSession("即将归档");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "即将归档",
      duration: "until_closed",
      listed: true,
    });
    ctx.sessions.update(main.id, null, { state: "archived" });
    ctx.emitRun(sessionRunFixture("run-gone", shared.remoteShareId!));
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-gone"), "session_gone finished");
    expect(ctx.remote.finished.find((f) => f.runId === "run-gone")!.body).toMatchObject({
      status: "failed",
      reasonCode: "session_gone",
    });
  });

  it("英文会话按英文模板生成输入", async () => {
    const ctx = setupRunnerContext();
    const enSession = await ctx.createMainSession("Export API", "en");
    const shared = await ctx.sessionShareService.share(enSession.id, {
      roomId: "room-1",
      name: "Export API",
      duration: "until_closed",
      listed: true,
    });
    ctx.remote.messages = [
      messageFixture(1, { body: "How should we paginate?" }),
      messageFixture(2, { threadRootId: "m-1", body: "@Export API switch to cursor pagination" }),
    ];
    ctx.emitRun(sessionRunFixture("run-en", shared.remoteShareId!));
    await until(() => ctx.runtime.turns.length === 1, "en turn started");
    const text = ctx.runtime.turns[0]!.input[0]?.type === "text" ? ctx.runtime.turns[0]!.input[0].text : "";
    expect(text).toContain("from a teammate, not directly from this session's owner");
    ctx.completeTurn(enSession.id, "turn-1", "Done.");
    await until(() => ctx.remote.completed.length === 1, "en completed");
  });

  it("排队期间前一回合写入大量事件超过 eventsMax 时，本回合仍能拿到完整回答与执行过程（含 message.submitted）", async () => {
    const ctx = setupRunnerContext({ eventsMax: 20 });
    const main = await ctx.createMainSession("高流量会话");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "高流量会话",
      duration: "until_closed",
      listed: true,
    });
    ctx.remote.messages = [
      messageFixture(1, { body: "话题根" }),
      messageFixture(2, { threadRootId: "m-1", body: "@高流量会话 查一下状态" }),
    ];

    // 主人先占住会话（turn-1），讨论任务进来排队。
    const ownerTurn = await ctx.messageService.send(main.id, { content: [{ type: "text", text: "主人正在跑" }] }, "owner-flood", {
      source: "user",
    });
    expect(ownerTurn.turnRef?.turnId).toBe("turn-1");

    ctx.emitRun(sessionRunFixture("run-flood", shared.remoteShareId!));
    await until(
      () => ctx.remote.progress.some((p) => p.runId === "run-flood" && p.body.progressCode === "queued_in_session"),
      "run-flood queued",
    );

    // 排队期间，主人前一回合写入远超 eventsMax（20）条流式事件。
    for (let index = 0; index < 45; index += 1) {
      ctx.append(main.id, "turn-1", "item.delta", { itemId: "delta-1", delta: `chunk-${String(index)}` });
    }
    ctx.completeTurn(main.id, "turn-1", "主人的回合完成");

    // 轮到讨论回合（turn-2）开始并完成。
    await until(() => ctx.runtime.turns.length === 2, "turn-2 started");
    ctx.completeTurn(main.id, "turn-2", "这是讨论回合的真实回答。");
    await until(() => ctx.remote.completed.length === 1, "run-flood completed");

    const completed = ctx.remote.completed[0]!.body;
    expect(completed.replyBody).toBe("这是讨论回合的真实回答。");
    const completedEvents = (completed.events ?? []) as Array<{ type: string; payload: Record<string, unknown> }>;
    const eventTypes = completedEvents.map((event) => event.type);
    expect(eventTypes).toContain("message.submitted");
    expect(eventTypes).toContain("item.completed");
    expect(eventTypes).toContain("turn.completed");
    const submittedEvent = completedEvents.find((event) => event.type === "message.submitted");
    expect(submittedEvent?.payload["source"]).toMatchObject({
      kind: "room",
      roomId: "room-1",
      runId: "run-flood",
    });

    // 再验证事件比 send() 返回还早到（落在 buffered 里）时，起点会定在本回合最早事件前一位，不漏掉早到的回答与事件。
    ctx.remote.messages.push(messageFixture(3, { threadRootId: "m-1", body: "@高流量会话 早到事件测试" }));
    ctx.runtime.onStartTurn = (_input, turnId) => {
      ctx.append(main.id, turnId, "turn.started", { turn: { id: turnId } });
      ctx.append(main.id, turnId, "item.completed", {
        item: { id: "msg-" + turnId, type: "agentMessage", text: "早到缓冲里的回答。" },
      });
    };
    ctx.emitRun(
      sessionRunFixture("run-early", shared.remoteShareId!, {
        triggerMessageId: "m-3",
        startedAt: "2026-12-01T10:10:00.000Z",
      }),
    );
    await until(() => ctx.runtime.turns.length === 3, "turn-3 started");
    ctx.runtime.onStartTurn = undefined;
    ctx.append(main.id, "turn-3", "turn.completed", { turn: { id: "turn-3", status: "completed" } });
    await until(() => ctx.remote.completed.length === 2, "run-early completed");
    expect(ctx.remote.completed[1]!.body.replyBody).toBe("早到缓冲里的回答。");
    const earlyEvents = (ctx.remote.completed[1]!.body.events ?? []) as Array<{ type: string }>;
    expect(earlyEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining(["message.submitted", "turn.started", "item.completed", "turn.completed"]),
    );
  });

  it("last_seen_seq 只推进到 trigger.seq，且只在回合正常完成时推进（失败 / 中断 / 卡死不推进）", async () => {
    let clock = 1_000_000;
    const ctx = setupRunnerContext({ progressIntervalMs: 10, stallMs: 1_000, now: () => clock });
    const main = await ctx.createMainSession("增量推进测试");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "增量推进测试",
      duration: "until_closed",
      listed: true,
    });
    const shareId = shared.remoteShareId!;
    // 话题里 m-2 是触发消息，m-3 是在读话题前别人刚发的新消息。
    ctx.remote.messages = [
      messageFixture(1, { body: "话题根消息" }),
      messageFixture(2, { threadRootId: "m-1", body: "@增量推进测试 先看第一版" }),
      messageFixture(3, { threadRootId: "m-1", body: "触发之后刚补充的条件" }),
    ];

    // 1) 回合以 failed 结束：last_seen_seq 不推进，保持 0。
    ctx.emitRun(sessionRunFixture("run-fail", shareId, { triggerMessageId: "m-2", startedAt: "2026-12-01T10:00:01.000Z" }));
    await until(() => ctx.runtime.turns.length === 1, "run-fail started");
    ctx.append(main.id, "turn-1", "turn.started", { turn: { id: "turn-1" } });
    ctx.append(main.id, "turn-1", "turn.completed", { turn: { id: "turn-1", status: "failed", error: { message: "boom" } } });
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-fail"), "run-fail finished");
    expect(ctx.roomSessionThreads.getLastSeenSeq(main.id, "room-1", "m-1")).toBe(0);

    // 2) 回合被中断：last_seen_seq 仍不推进，保持 0。
    ctx.emitRun(sessionRunFixture("run-int", shareId, { triggerMessageId: "m-2", startedAt: "2026-12-01T10:01:01.000Z" }));
    await until(() => ctx.runtime.turns.length === 2, "run-int started");
    ctx.append(main.id, "turn-2", "turn.started", { turn: { id: "turn-2" } });
    ctx.append(main.id, "turn-2", "turn.interrupted", { turn: { id: "turn-2" } });
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-int"), "run-int finished");
    expect(ctx.roomSessionThreads.getLastSeenSeq(main.id, "room-1", "m-1")).toBe(0);

    // 3) 重试并正常完成：仍能看到完整话题（m-1），完成后只推进到 trigger.seq（2），不跳过 m-3。
    ctx.emitRun(sessionRunFixture("run-ok-1", shareId, { triggerMessageId: "m-2", startedAt: "2026-12-01T10:02:01.000Z" }));
    await until(() => ctx.runtime.turns.length === 3, "run-ok-1 started");
    const retryText = ctx.runtime.turns[2]!.input[0]?.type === "text" ? ctx.runtime.turns[2]!.input[0].text : "";
    expect(retryText).toContain("话题根消息");
    ctx.completeTurn(main.id, "turn-3", "第一版已看完");
    await until(() => ctx.remote.completed.length === 1, "run-ok-1 completed");
    expect(ctx.roomSessionThreads.getLastSeenSeq(main.id, "room-1", "m-1")).toBe(2);

    // 4) 下一次被 m-4 触发时，m-3 仍会作为未看过的新消息提供给模型。
    ctx.remote.messages.push(messageFixture(4, { threadRootId: "m-1", body: "@增量推进测试 按补充条件改" }));
    ctx.emitRun(sessionRunFixture("run-ok-2", shareId, { triggerMessageId: "m-4", startedAt: "2026-12-01T10:03:01.000Z" }));
    await until(() => ctx.runtime.turns.length === 4, "run-ok-2 started");
    const nextText = ctx.runtime.turns[3]!.input[0]?.type === "text" ? ctx.runtime.turns[3]!.input[0].text : "";
    expect(nextText).toContain("触发之后刚补充的条件");
    ctx.completeTurn(main.id, "turn-4", "已按补充条件改完");
    await until(() => ctx.remote.completed.length === 2, "run-ok-2 completed");
    expect(ctx.roomSessionThreads.getLastSeenSeq(main.id, "room-1", "m-1")).toBe(4);
    clock += 10;
  });

  it("等主人确认期间不做卡死判定；审批处理完后从那一刻重新计时", async () => {
    let clock = 2_000_000;
    const ctx = setupRunnerContext({ progressIntervalMs: 10, stallMs: 1_000, now: () => clock });
    const main = await ctx.createMainSession("审批卡死测试");
    const shared = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "审批卡死测试",
      duration: "until_closed",
      listed: true,
    });
    const shareId = shared.remoteShareId!;
    ctx.remote.messages = [
      messageFixture(1, { body: "写文件" }),
      messageFixture(2, { threadRootId: "m-1", body: "@审批卡死测试 改一下配置" }),
      messageFixture(3, { threadRootId: "m-1", body: "@审批卡死测试 再试一次" }),
    ];

    // 场景 A：等确认超过 5 倍 stallMs 不误杀，确认后继续跑完。
    ctx.emitRun(sessionRunFixture("run-wait-ok", shareId, { triggerMessageId: "m-2", startedAt: "2026-12-01T10:00:00.000Z" }));
    await until(() => ctx.runtime.turns.length === 1, "turn-1 started");
    ctx.append(main.id, "turn-1", "approval.requested", {
      approvalId: "appr-stall-1",
      approvalRef: "ref-stall-1",
      kind: "command",
    });
    await until(
      () => ctx.remote.progress.some((p) => p.runId === "run-wait-ok" && p.body.progressCode === "awaiting_owner_approval"),
      "awaiting_owner_approval reported",
    );

    // 推进 5 倍 stallMs，多等几个 tick：不能判卡死、不能发中断。
    clock += 5_000;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ctx.remote.finished).toHaveLength(0);
    expect(ctx.runtime.interrupts).toHaveLength(0);

    // 主人审批通过后，从这一刻重新计时：前进半个 stallMs 仍不算卡死，随后正常完成。
    ctx.append(main.id, "turn-1", "approval.resolved", {
      approvalId: "appr-stall-1",
      approvalRef: "ref-stall-1",
      decision: "accept",
    });
    clock += 500;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.remote.finished).toHaveLength(0);
    ctx.completeTurn(main.id, "turn-1", "审批后执行完成");
    await until(() => ctx.remote.completed.length === 1, "run-wait-ok completed");

    // 场景 B：审批处理完之后若再次静默超过 stallMs，则从审批完成时刻起算判定卡死。
    ctx.emitRun(sessionRunFixture("run-wait-stall", shareId, { triggerMessageId: "m-3", startedAt: "2026-12-01T10:05:00.000Z" }));
    await until(() => ctx.runtime.turns.length === 2, "turn-2 started");
    ctx.append(main.id, "turn-2", "approval.requested", {
      approvalId: "appr-stall-2",
      approvalRef: "ref-stall-2",
      kind: "command",
    });
    await until(
      () => ctx.remote.progress.some((p) => p.runId === "run-wait-stall" && p.body.progressCode === "awaiting_owner_approval"),
      "second awaiting_owner_approval reported",
    );
    clock += 5_000;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.remote.finished).toHaveLength(0);

    ctx.append(main.id, "turn-2", "approval.resolved", {
      approvalId: "appr-stall-2",
      approvalRef: "ref-stall-2",
      decision: "accept",
    });
    clock += 1_500;
    await until(() => ctx.remote.finished.some((f) => f.runId === "run-wait-stall"), "run-wait-stall stalled");
    expect(ctx.remote.finished.find((f) => f.runId === "run-wait-stall")!.body).toMatchObject({
      status: "failed",
      reasonCode: "stalled",
    });
  });
});

describe("SessionShareService（S1b-2）", () => {
  it("非主会话被拒、项目对不上被拒、clientKey 复用、mentionTarget 行为、归档时关闭共享与 sync 补关", async () => {
    const ctx = setupRunnerContext();
    const main = await ctx.createMainSession("订单导出");
    const delegateChild = await ctx.sessionService.create(
      ctx.project.id,
      { title: "委派子会话", purpose: "general" },
      {},
      { locale: "zh-CN", remoteProjectId: "proj-1", graph: { parentSessionId: main.id, rootSessionId: main.id, relation: "delegate" } },
    );
    const roomTask = await ctx.sessionService.create(
      ctx.project.id,
      { title: "房间任务", purpose: "general" },
      {},
      { kind: "room_task", locale: "zh-CN" },
    );
    const otherProjSession = await ctx.createMainSession("别的项目的会话", "zh-CN", "proj-2");

    // 非主会话被拒（400）。
    await expect(
      ctx.sessionShareService.share(delegateChild.id, { roomId: "room-1", name: "子会话", duration: "until_closed", listed: true }),
    ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    await expect(
      ctx.sessionShareService.share(roomTask.id, { roomId: "room-1", name: "房间任务", duration: "until_closed", listed: true }),
    ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });

    // 项目对不上被拒（400）。
    await expect(
      ctx.sessionShareService.share(otherProjSession.id, { roomId: "room-1", name: "跨项目", duration: "until_closed", listed: true }),
    ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });

    // 需求会话带上 requirementId，并且复用 clientKey。
    const reqSession = await ctx.sessionService.createFromRequirement(ctx.project.id, {
      locale: "zh-CN",
      title: "需求 88 实现",
      remoteProjectId: "proj-1",
      remoteRequirementId: "req-88",
      requirementVersion: 1,
      requirementNumber: 88,
      setup: {},
    });
    const firstOpen = await ctx.sessionShareService.share(reqSession.id, {
      roomId: "room-1",
      name: "需求 88",
      duration: "two_hours",
      listed: true,
    });
    expect(ctx.remote.openCalls.at(-1)!.input.requirementId).toBe("req-88");
    expect(ctx.ensuredKinds).toContain("codex");
    const firstClientKey = ctx.remote.openCalls.at(-1)!.input.clientKey;
    expect(firstClientKey).toBe(firstOpen.id);

    // 再次共享同一个会话到同一个房间：复用同一个 clientKey！
    const secondOpen = await ctx.sessionShareService.share(reqSession.id, {
      roomId: "room-1",
      name: "需求 88（改名）",
      duration: "today",
      listed: true,
    });
    expect(secondOpen.id).toBe(firstOpen.id);
    expect(ctx.remote.openCalls.at(-1)!.input.clientKey).toBe(firstClientKey);
    expect(secondOpen.remoteShareId).toBe(firstOpen.remoteShareId);

    // mentionTarget：已经 listed 共享的直接返回共享 ID（不改 listed=false）；没共享的建 listed=false 的共享再返回。
    const alreadyListed = await ctx.sessionShareService.mentionTarget("room-1", reqSession.id);
    expect(alreadyListed.created).toBe(false);
    expect(alreadyListed.shareId).toBe(firstOpen.remoteShareId);
    expect(alreadyListed.share.listed).toBe(true);

    const unlistedTarget = await ctx.sessionShareService.mentionTarget("room-1", main.id);
    expect(unlistedTarget.created).toBe(true);
    expect(unlistedTarget.share.listed).toBe(false);

    // mySessions：包含本机该项目未删除的主会话（含已归档并标出来），不含委派子会话和房间任务。
    const archivedMain = await ctx.createMainSession("已归档主会话");
    await ctx.sessionService.update(archivedMain.id, null, { state: "archived" });
    const my = await ctx.sessionShareService.mySessions("room-1");
    const byId = new Map(my.items.map((item) => [item.sessionId, item]));
    expect(byId.has(main.id)).toBe(true);
    expect(byId.has(reqSession.id)).toBe(true);
    expect(byId.get(reqSession.id)?.requirement?.number).toBe(88);
    expect(byId.get(archivedMain.id)?.archived).toBe(true);
    expect(byId.has(delegateChild.id)).toBe(false);
    expect(byId.has(roomTask.id)).toBe(false);
    expect(byId.has(otherProjSession.id)).toBe(false);

    // 会话归档时自动关闭它的共享（reason=session_gone）；失败记日志并在下次 runner.sync() 补关。
    ctx.remote.failCloseCount = 1;
    await ctx.sessionService.update(reqSession.id, null, { state: "archived" });
    await until(() => ctx.remote.closeCalls.some((c) => c.shareId === firstOpen.remoteShareId), "first close attempted");
    expect(ctx.remote.closeCalls.at(-1)).toEqual({ shareId: firstOpen.remoteShareId, input: { reason: "session_gone" } });
    // 第一次关闭失败了：记录日志，本机 closedAt 仍为 null 等补关。
    await until(() => ctx.logs.some((line) => line["event"] === "suduo.session_share.close_failed"), "close failure logged");
    expect(ctx.roomSessionShares.getById(firstOpen.id)?.closedAt).toBeNull();

    // 下一次执行器 sync() 补关成功！
    await ctx.runner.sync();
    expect(ctx.roomSessionShares.getById(firstOpen.id)?.closedAt).not.toBeNull();
    expect(ctx.remote.shares.get(firstOpen.remoteShareId!)?.closedReason).toBe("session_gone");
  });

  it("mentionTarget 在本机记录还开着且 listed=true 时：远程取列表失败直接抛错，不降级覆盖原共享；远程找不到或已过期才重建", async () => {
    const ctx = setupRunnerContext();
    const main = await ctx.createMainSession("重要会话");
    const opened = await ctx.sessionShareService.share(main.id, {
      roomId: "room-1",
      name: "公开共享名称",
      duration: "two_hours",
      listed: true,
    });
    const callsBefore = ctx.remote.openCalls.length;

    // 远程列表接口网络抖动报错 -> 直接抛出去，不调 openSessionShare 覆盖为 listed=false。
    ctx.remote.failListSharesError = new ApiError(503, "DEPENDENCY_UNAVAILABLE", "network blip");
    await expect(ctx.sessionShareService.mentionTarget("room-1", main.id)).rejects.toMatchObject({
      statusCode: 503,
      code: "DEPENDENCY_UNAVAILABLE",
    });
    expect(ctx.remote.openCalls).toHaveLength(callsBefore);
    expect(ctx.remote.shares.get(opened.remoteShareId!)?.listed).toBe(true);
    expect(ctx.remote.shares.get(opened.remoteShareId!)?.name).toBe("公开共享名称");
    expect(ctx.roomSessionShares.getById(opened.id)?.listed).toBe(true);

    // 远程恢复但该共享已过期 -> 才按新建 unlisted 共享走。
    ctx.remote.failListSharesError = null;
    const remoteShare = ctx.remote.shares.get(opened.remoteShareId!)!;
    ctx.remote.shares.set(opened.remoteShareId!, {
      ...remoteShare,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const recreated = await ctx.sessionShareService.mentionTarget("room-1", main.id);
    expect(recreated.created).toBe(true);
    expect(recreated.share.listed).toBe(false);
    expect(ctx.remote.openCalls).toHaveLength(callsBefore + 1);
  });

  it("SessionShareService 与 AgentPresence 联动：共享会话开启即常驻、/api/v2/agents/self 返回 sessionShareKinds、关闭 / 归档 / 补关后清理种类与保活", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-share-presence-"));
    temporaryPaths.push(dir);
    const db = openBetterSqlite3Database(":memory:");
    runMigrations(db);
    const projects = new ProjectRepository(db);
    const sessions = new SessionRepository(db);
    const reqRefs = new RequirementSessionRefRepository(db);
    const projRefs = new ProjectSessionRefRepository(db);
    const sharesRepo = new RoomSessionShareRepository(db);
    const remote = new FakeSessionShareRemote(requirementFixture());
    remote.rooms.set("room-1", roomFixture());
    let retained = 0;
    const presence = new AgentPresence({
      dataDirectory: dir,
      remote: {
        registerAgent: async (input) => ({
          ...AGENT,
          id: input.kind === "codex" ? "agent-codex" : `agent-${input.kind ?? "codex"}`,
          kind: input.kind ?? "codex",
          activeShareCount: 0,
        }),
        heartbeatAgent: async (agentId) => ({
          ...AGENT,
          id: agentId,
          kind: agentId.replace(/^agent-/u, ""),
          activeShareCount: 0,
        }),
      },
      currentUserId: () => DEV.id,
      browserActive: () => false,
      activity: {
        retainStream: () => {
          retained += 1;
          return () => {
            retained -= 1;
          };
        },
      },
      serverKey: () => SERVER_ORIGIN,
      kindProblem: (kind) => (kind === "codex" ? null : `${kind} not read-only`),
      hasOpenSessionShares: () => sharesRepo.hasOpenListedShares(SERVER_ORIGIN),
      hasOpenSessionSharesForKind: (kind) => sharesRepo.hasOpenListedSharesForKind(SERVER_ORIGIN, kind),
      intervalMs: 60_000,
      log: () => undefined,
    });
    const service = new SessionShareService({
      shares: sharesRepo,
      sessions,
      requirementRefs: reqRefs,
      projectRefs: projRefs,
      remote,
      presence,
      serverOrigin: () => SERVER_ORIGIN,
      log: () => undefined,
    });
    const httpCtx = createMinimalHttpContext(new FakeRuntime(), {
      roomSessionShares: service,
      rooms: {
        remote: {
          forward: async () => ({ status: 200, body: {} }),
          uploadRoomFile: async () => ({ status: 200, body: {} }),
          downloadRoomFile: async () => new Response(null, { status: 200 }),
        },
        agentState: () => presence.state(),
        removeAgentKind: (kind) => presence.removeKind(kind),
      },
    });
    cleanups.push(async () => {
      presence.stop();
      await httpCtx.close();
      db.close();
    });

    presence.restart();
    await until(() => presence.currentAgent() !== null, "codex registered");
    expect(retained).toBe(0);

    const project = projects.create({ name: "订单", rootPath: dir, rootPathKey: dir });
    const cursorSession1 = sessions.create({ projectId: project.id, title: "Cursor 会话 1", state: "active", agentId: "cursor" });
    const cursorSession2 = sessions.create({ projectId: project.id, title: "Cursor 会话 2", state: "active", agentId: "cursor" });
    projRefs.create({ sessionId: cursorSession1.id, remoteProjectId: "proj-1" });
    projRefs.create({ sessionId: cursorSession2.id, remoteProjectId: "proj-1" });

    // 开启 listed 共享会话 -> 立即常驻，且 /api/v2/agents/self 返回 sessionShareKinds: ["cursor"]。
    const share1 = await service.share(cursorSession1.id, {
      roomId: "room-1",
      name: "Cursor 1",
      duration: "until_closed",
      listed: true,
    });
    expect(retained).toBe(1);
    const selfRes = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v2/agents/self",
      headers: { host: "127.0.0.1:8787" },
    });
    expect(selfRes.statusCode).toBe(200);
    expect(selfRes.json()).toMatchObject({ sessionShareKinds: ["cursor"] });

    // 还有开着的共享会话在使用 cursor -> DELETE /api/v2/agents/self/kinds/cursor 回 400。
    const deleteBlocked = await httpCtx.server.inject({
      method: "DELETE",
      url: "/api/v2/agents/self/kinds/cursor",
      headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" },
    });
    expect(deleteBlocked.statusCode).toBe(400);
    expect(deleteBlocked.json().error.message).toBe("这个种类有会话正共享在讨论里，先关闭共享");

    // 同一房间再开第二个 cursor 共享：关掉第一个后，因为第二个还在开着，cursor 仍保留。
    const share2 = await service.share(cursorSession2.id, {
      roomId: "room-1",
      name: "Cursor 2",
      duration: "until_closed",
      listed: true,
    });
    await service.close(share1.id);
    expect(presence.state().sessionShareKinds).toEqual(["cursor"]);
    expect(presence.agentById("agent-cursor")).not.toBeNull();
    expect(retained).toBe(1);

    // 第二个会话归档且第一次关闭失败 -> 仍在 sessionShareKinds；reconcileClosedSessions 补关成功后清掉种类并释放常驻。
    sessions.update(cursorSession2.id, null, { state: "archived" });
    remote.failCloseCount = 1;
    await service.closeForSessionGone(cursorSession2.id);
    expect(sharesRepo.getById(share2.id)?.closedAt).toBeNull();
    expect(presence.state().sessionShareKinds).toEqual(["cursor"]);
    expect(retained).toBe(1);

    await service.reconcileClosedSessions();
    expect(sharesRepo.getById(share2.id)?.closedAt).not.toBeNull();
    expect(presence.state().sessionShareKinds).toEqual([]);
    expect(presence.agentById("agent-cursor")).toBeNull();
    expect(retained).toBe(0);
  });
});

describe("本机共享会话路由、代理路由与 remote-client（S1b-2）", () => {
  const WRITE_HEADERS = {
    host: "127.0.0.1:8787",
    origin: "http://127.0.0.1:8787",
  };

  it("6 个本机接口（含 Idempotency-Key、host/origin 校验）与 2 个代理路由可用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-share-routes-"));
    temporaryPaths.push(dir);
    const settings = new RequirementsSettingsStore(dir, SERVER_ORIGIN);
    const credentials = new RequirementsCredentialStore(dir);
    credentials.save({
      baseUrl: SERVER_ORIGIN,
      accessToken: "tok-1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      user: { id: DEV.id, displayName: DEV.displayName, loginName: "dev", createdAt: "2026-12-01T00:00:00.000Z" },
    });
    const remoteRequests: Array<{ method: string; path: string; body: string | null }> = [];
    let nextId = 1;
    const remoteClient = new RequirementsRemoteClient(settings, credentials, async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : null;
      remoteRequests.push({ method, path: url.pathname, body });
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/v2/rooms/room-1" && method === "GET") {
        return json(200, roomFixture());
      }
      if (url.pathname === "/v2/rooms/room-1/session-shares" && method === "GET") {
        return json(200, { items: [{ id: "rs-1", roomId: "room-1", owner: DEV, agent: AGENT, name: "导出", requirement: null, listed: true, startedAt: "2026-12-01T10:00:00.000Z", expiresAt: null, closedAt: null, closedReason: null }] });
      }
      if (url.pathname === "/v2/rooms/room-1/session-shares" && method === "POST") {
        const parsed = JSON.parse(body ?? "{}") as OpenSessionShareRequest;
        return json(201, {
          id: `rs-${String(nextId++)}`,
          roomId: "room-1",
          owner: DEV,
          agent: AGENT,
          name: parsed.name,
          requirement: null,
          listed: parsed.listed,
          startedAt: "2026-12-01T10:00:00.000Z",
          expiresAt: parsed.expiresAt ?? null,
          closedAt: null,
          closedReason: null,
        });
      }
      if (url.pathname === "/v2/session-shares/rs-1" && method === "PATCH") {
        const parsed = JSON.parse(body ?? "{}") as UpdateSessionShareRequest;
        return json(200, {
          id: "rs-1",
          roomId: "room-1",
          owner: DEV,
          agent: AGENT,
          name: parsed.name ?? "导出",
          requirement: null,
          listed: parsed.listed ?? true,
          startedAt: "2026-12-01T10:00:00.000Z",
          expiresAt: null,
          closedAt: null,
          closedReason: null,
        });
      }
      if (url.pathname === "/v2/session-shares/rs-1/close" && method === "POST") {
        return json(200, {
          id: "rs-1",
          roomId: "room-1",
          owner: DEV,
          agent: AGENT,
          name: "导出",
          requirement: null,
          listed: true,
          startedAt: "2026-12-01T10:00:00.000Z",
          expiresAt: null,
          closedAt: "2026-12-01T11:00:00.000Z",
          closedReason: "closed",
        });
      }
      if (url.pathname === "/v2/rooms/room-1/messages/m-9" && method === "GET") {
        return json(200, messageFixture(9, { id: "m-9", body: "单条消息内容" }));
      }
      return json(404, { error: { code: "NOT_FOUND", message: "not found", requestId: "r" } });
    });

    // 验证 remote-client 5 个方法直接可用。
    expect((await remoteClient.getRoomMessage("room-1", "m-9")).body).toBe("单条消息内容");
    expect((await remoteClient.listSessionShares("room-1")).items).toHaveLength(1);

    const runtime = new FakeRuntime();
    const shareDb = openBetterSqlite3Database(":memory:");
    runMigrations(shareDb);
    const shareProjects = new ProjectRepository(shareDb);
    const shareSessions = new SessionRepository(shareDb);
    const shareService = new SessionShareService({
      shares: new RoomSessionShareRepository(shareDb),
      sessions: shareSessions,
      requirementRefs: new RequirementSessionRefRepository(shareDb),
      projectRefs: new ProjectSessionRefRepository(shareDb),
      remote: remoteClient,
      presence: { ensureKind: async () => AGENT },
      serverOrigin: () => SERVER_ORIGIN,
    });
    const httpCtx = createMinimalHttpContext(runtime, {
      roomSessionShares: shareService,
      rooms: {
        remote: remoteClient,
        agentState: () => ({ status: "ready", agent: AGENT, message: null, activeRun: null, queuedRuns: 0 }),
      },
    });
    cleanups.push(async () => {
      await httpCtx.close();
      shareDb.close();
    });

    const project = shareProjects.create({ name: "订单", rootPath: dir, rootPathKey: dir });
    const session = shareSessions.create({ projectId: project.id, title: "我的主会话", state: "active" });
    new ProjectSessionRefRepository(shareDb).create({ sessionId: session.id, remoteProjectId: "proj-1" });

    // 写接口缺 Origin -> 403 ORIGIN_REJECTED。
    const noOrigin = await httpCtx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.id}/room-shares`,
      headers: { host: "127.0.0.1:8787", "idempotency-key": "k-no-origin" },
      payload: { roomId: "room-1", name: "导出", duration: "until_closed", listed: true },
    });
    expect(noOrigin.statusCode).toBe(403);

    // 写接口缺 Idempotency-Key -> 400 VALIDATION_ERROR。
    const noKey = await httpCtx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.id}/room-shares`,
      headers: WRITE_HEADERS,
      payload: { roomId: "room-1", name: "导出", duration: "until_closed", listed: true },
    });
    expect(noKey.statusCode).toBe(400);

    // POST /api/v1/sessions/:sessionId/room-shares（带 Idempotency-Key）+ 重复重放。
    const openRes = await httpCtx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.id}/room-shares`,
      headers: { ...WRITE_HEADERS, "idempotency-key": "k-open-1" },
      payload: { roomId: "room-1", name: "导出", duration: "until_closed", listed: true },
    });
    expect(openRes.statusCode).toBe(201);
    const created = openRes.json() as { id: string; remoteShareId: string };
    expect(created.remoteShareId).toBe("rs-1");

    const openCallsBeforeReplay = remoteRequests.filter((r) => r.method === "POST" && r.path === "/v2/rooms/room-1/session-shares").length;
    const replayRes = await httpCtx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.id}/room-shares`,
      headers: { ...WRITE_HEADERS, "idempotency-key": "k-open-1" },
      payload: { roomId: "room-1", name: "导出", duration: "until_closed", listed: true },
    });
    expect(replayRes.statusCode).toBe(201);
    expect(remoteRequests.filter((r) => r.method === "POST" && r.path === "/v2/rooms/room-1/session-shares").length).toBe(
      openCallsBeforeReplay,
    );

    // GET /api/v1/sessions/:sessionId/room-shares
    const listRes = await httpCtx.server.inject({
      method: "GET",
      url: `/api/v1/sessions/${session.id}/room-shares`,
      headers: { host: "127.0.0.1:8787" },
    });
    expect(listRes.statusCode).toBe(200);
    expect((listRes.json() as { items: unknown[] }).items).toHaveLength(1);

    // PATCH /api/v1/room-shares/:id
    const patchRes = await httpCtx.server.inject({
      method: "PATCH",
      url: `/api/v1/room-shares/${created.id}`,
      headers: { ...WRITE_HEADERS, "idempotency-key": "k-patch-1" },
      payload: { name: "导出（改名）" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect((patchRes.json() as { remote: { name: string } }).remote.name).toBe("导出（改名）");

    // GET /api/v1/rooms/:roomId/my-sessions
    const myRes = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v1/rooms/room-1/my-sessions",
      headers: { host: "127.0.0.1:8787" },
    });
    expect(myRes.statusCode).toBe(200);
    expect((myRes.json() as { items: Array<{ sessionId: string }> }).items.map((i) => i.sessionId)).toEqual([session.id]);

    // POST /api/v1/rooms/:roomId/my-sessions/:sessionId/mention
    const mentionRes = await httpCtx.server.inject({
      method: "POST",
      url: `/api/v1/rooms/room-1/my-sessions/${session.id}/mention`,
      headers: { ...WRITE_HEADERS, "idempotency-key": "k-mention-1" },
    });
    expect(mentionRes.statusCode).toBe(200);
    expect((mentionRes.json() as { shareId: string }).shareId).toBe("rs-1");

    // POST /api/v1/room-shares/:id/close
    const closeRes = await httpCtx.server.inject({
      method: "POST",
      url: `/api/v1/room-shares/${created.id}/close`,
      headers: { ...WRITE_HEADERS, "idempotency-key": "k-close-1" },
      payload: { reason: "closed" },
    });
    expect(closeRes.statusCode).toBe(200);
    expect((closeRes.json() as { active: boolean }).active).toBe(false);

    // 两个代理路由：GET /api/v2/rooms/:roomId/session-shares 与 GET /api/v2/rooms/:roomId/messages/:messageId
    const proxyShares = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v2/rooms/room-1/session-shares",
      headers: { host: "127.0.0.1:8787" },
    });
    expect(proxyShares.statusCode).toBe(200);
    expect((proxyShares.json() as { items: Array<{ id: string }> }).items[0]?.id).toBe("rs-1");

    const proxyMessage = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v2/rooms/room-1/messages/m-9",
      headers: { host: "127.0.0.1:8787" },
    });
    expect(proxyMessage.statusCode).toBe(200);
    expect((proxyMessage.json() as { body: string }).body).toBe("单条消息内容");
  });
});
