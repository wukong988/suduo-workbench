import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AttentionItemDto, JsonValue, Locale } from "@suduo/client-contracts";
import { DeskHub, type DeskSignal } from "../src/application/desk/desk-hub.js";
import { DeskService } from "../src/application/desk/desk-service.js";
import { SessionReadTracker } from "../src/application/desk/session-read-tracker.js";
import { EventBroker } from "../src/application/event-broker.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { SessionListService } from "../src/application/session-list-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionListRepository } from "../src/infrastructure/db/repositories/session-list-repository.js";
import { SessionMarkRepository } from "../src/infrastructure/db/repositories/session-mark-repository.js";
import { SessionReadRepository } from "../src/infrastructure/db/repositories/session-read-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { registerDeskRoutes } from "../src/infrastructure/http/routes/desk-routes.js";

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const reads = new SessionReadRepository(database);
  const marks = new SessionMarkRepository(database);
  const broker = new EventBroker();
  const ledger = new EventLedger(database, events, approvals, broker, sessions);
  const hub = new DeskHub();
  const signals: DeskSignal[] = [];
  hub.subscribe((signal) => signals.push(signal));
  const tracker = new SessionReadTracker({ reads, events, sessions, hub });
  broker.subscribeAll((event) => tracker.onEvent(event));

  const workspaceDir = mkdtempSync(join(tmpdir(), "suduo-desk-"));
  cleanupDirs.push(workspaceDir);
  const project = projects.create({ id: "proj-1", name: "SuDuo", rootPath: workspaceDir, rootPathKey: workspaceDir });

  let threadNo = 0;
  function createSession(id: string, graph?: { parent: string; relation: "delegate" | "review" | "continue" }) {
    const session = sessions.create({
      id,
      projectId: project.id,
      title: `会话 ${id}`,
      state: "active",
      approvalMode: "ask",
      agentId: "codex",
      ...(graph === undefined
        ? {}
        : { graph: { parentSessionId: graph.parent, rootSessionId: graph.parent, relation: graph.relation } }),
    });
    threadNo += 1;
    const thread = threads.attach({
      sessionId: session.id,
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: `th-${String(threadNo)}` },
      primary: true,
    });
    return { session, thread };
  }

  let turnNo = 0;
  /** 每个会话当前那一轮（结束事件要对上自己那一轮的 id）。 */
  const currentTurn = new Map<string, string>();
  function turn(
    target: ReturnType<typeof createSession>,
    type: "turn.started" | "turn.completed" | "turn.interrupted" | "turn.start-failed",
    status: string | null = null,
    ts = 1_000,
  ): void {
    if (type === "turn.started") {
      turnNo += 1;
      currentTurn.set(target.session.id, `turn-${String(turnNo)}`);
    }
    const turnId = currentTurn.get(target.session.id) ?? "turn-0";
    ledger.append({
      sessionId: target.session.id,
      sessionThreadId: target.thread.id,
      event: {
        source: "runtime",
        type,
        payload: (status === null ? { turn: { id: turnId } } : { turn: { id: turnId, status } }) as JsonValue,
        threadRef: target.thread.threadRef,
        turnRef: { threadId: target.thread.threadRef.threadId, turnId },
        ts,
      },
    });
  }

  const sessionList = new SessionListService({
    list: new SessionListRepository(database),
    threads,
    events,
    approvals,
    reads,
  });
  let attentionItems: AttentionItemDto[] = [];
  const desk = new DeskService({
    list: new SessionListRepository(database),
    sessionList,
    events,
    reads,
    attention: { list: () => ({ items: attentionItems, count: attentionItems.length }) },
    marks,
    now: () => 10_000,
  });

  return {
    database,
    sessions,
    reads,
    marks,
    hub,
    signals,
    desk,
    sessionList,
    createSession,
    turn,
    setAttention: (items: AttentionItemDto[]) => {
      attentionItems = items;
    },
  };
}

const alerts = (signals: DeskSignal[]) => signals.filter((signal) => signal.type === "alert");

describe("SessionReadTracker：一轮结束记未读、发提醒", () => {
  it("完成 → 未读并提醒；看过后清掉；再完成又未读", () => {
    const h = createHarness();
    const a = h.createSession("a");
    h.turn(a, "turn.started");
    expect(h.reads.get("a")).toBeNull();
    h.turn(a, "turn.completed", "completed", 2_000);
    expect(h.reads.get("a")).toEqual({ unread: true, finishedAt: 2_000, outcome: "completed" });
    expect(alerts(h.signals)).toEqual([expect.objectContaining({ sessionId: "a", kind: "completed" })]);

    h.reads.markSeen("a", 3_000);
    expect(h.reads.get("a")?.unread).toBe(false);
    h.turn(a, "turn.started", null, 4_000);
    h.turn(a, "turn.completed", "completed", 5_000);
    expect(h.reads.get("a")?.unread).toBe(true);
  });

  it("失败记 failed；用户停止（interrupted）不算结束、不提醒", () => {
    const h = createHarness();
    const a = h.createSession("a");
    h.turn(a, "turn.started");
    h.turn(a, "turn.completed", "interrupted", 2_000);
    h.turn(a, "turn.started");
    h.turn(a, "turn.interrupted", null, 2_100);
    expect(h.reads.get("a")).toBeNull();
    expect(alerts(h.signals)).toEqual([]);

    h.turn(a, "turn.started");
    h.turn(a, "turn.completed", "failed", 3_000);
    expect(h.reads.get("a")).toEqual({ unread: true, finishedAt: 3_000, outcome: "failed" });
    expect(alerts(h.signals).at(-1)).toMatchObject({ kind: "failed" });
  });

  it("手动标未读：一直未读，直到下次看过", () => {
    const h = createHarness();
    h.createSession("a");
    h.reads.setUnread("a", true, 1_000);
    expect(h.reads.get("a")?.unread).toBe(true);
    expect(h.reads.unreadIds()).toEqual(["a"]);
    h.reads.markSeen("a", 2_000);
    expect(h.reads.get("a")?.unread).toBe(false);
    expect(h.reads.markAllSeen()).toEqual([]);
  });

  it("子会话归到上级：上级在跑时子会话结束不提醒；整棵树停下时按上级完成提醒一次", () => {
    const h = createHarness();
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    const reviewer = h.createSession("reviewer", { parent: "worker", relation: "review" });
    expect(h.reads.deskRootOf("reviewer")).toBe("lead");
    expect(h.reads.foldedTree("lead").sort()).toEqual(["lead", "reviewer", "worker"]);

    h.turn(lead, "turn.started");
    h.turn(worker, "turn.started");
    h.turn(worker, "turn.completed", "completed", 2_000);
    expect(alerts(h.signals)).toEqual([]);
    expect(h.reads.get("worker")).toBeNull();

    // 主理先收尾，但评审还在跑：仍不提醒。
    h.turn(reviewer, "turn.started");
    h.turn(lead, "turn.completed", "completed", 3_000);
    expect(alerts(h.signals)).toEqual([]);

    h.turn(reviewer, "turn.completed", "failed", 4_000);
    expect(h.reads.get("lead")).toEqual({ unread: true, finishedAt: 4_000, outcome: "completed" });
    expect(alerts(h.signals)).toEqual([expect.objectContaining({ sessionId: "lead", kind: "completed" })]);
    // 「接着做」不收进上级。
    h.createSession("next", { parent: "lead", relation: "continue" });
    expect(h.reads.deskRootOf("next")).toBe("next");
  });

  it("看板会话自己失败马上算，不等子会话", () => {
    const h = createHarness();
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.turn(worker, "turn.started");
    h.turn(lead, "turn.started");
    h.turn(lead, "turn.start-failed", null, 2_000);
    expect(h.reads.get("lead")?.outcome).toBe("failed");
  });

  it("每条相关事件都让看板会话那一项变化（子会话的归到上级）", () => {
    const h = createHarness();
    h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.turn(worker, "turn.started");
    expect(h.signals.at(-1)).toEqual({ type: "changed", sessionId: "lead" });
  });
});

describe("DeskService：看板候选", () => {
  it("子会话收进上级；在跑并上子会话；需要我归到上级；备注取第一行；列表项带未读", () => {
    const h = createHarness();
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.createSession("idle");
    h.turn(worker, "turn.started", null, 9_000);
    h.marks.update("session", "lead", { note: "  \n导出加部门筛选\n做完发产品" });
    h.reads.setUnread("lead", true, 9_500);
    h.setAttention([
      { id: "approval:1", kind: "approval", title: "t", summary: "运行命令：pnpm test", url: "/sessions/worker", createdAt: 9_100, sessionId: "worker", directAction: "approve" },
      { id: "room_mention:1", kind: "room_mention", title: "t", summary: "s", url: "/p", createdAt: 9_000, roomId: "r", directAction: null },
    ]);

    const items = h.desk.list("zh-CN");
    expect(items.map((item) => item.session.id).sort()).toEqual(["idle", "lead"]);
    const item = items.find((entry) => entry.session.id === "lead");
    expect(item).toMatchObject({
      treeRunning: true,
      treeRunningSince: 9_000,
      needs: [{ id: "approval:1", kind: "approval", sessionId: "worker", summary: "运行命令：pnpm test" }],
      mark: { mark: null, noteFirstLine: "导出加部门筛选", noteHasMore: true },
    });
    expect(item?.session.readState).toEqual({ unread: true, finishedAt: null, outcome: null });
    expect(h.desk.item("worker", "zh-CN")?.session.id).toBe("lead");

    // 列表接口：子会话不带未读，看板会话带。
    const listed = h.sessionList.list({}, "zh-CN" as Locale).items;
    expect(listed.find((entry) => entry.id === "worker")?.readState).toBeUndefined();
    expect(listed.find((entry) => entry.id === "idle")?.readState).toEqual({ unread: false, finishedAt: null, outcome: null });
    void lead;
  });

  it("归档的看板会话：单项为 null（前端从看板移除）", () => {
    const h = createHarness();
    h.createSession("a");
    h.database.prepare("UPDATE sessions SET state = 'archived', archived_at = 1 WHERE id = 'a'").run();
    expect(h.desk.item("a", "zh-CN")).toBeNull();
  });
});

describe("看板接口与状态流", () => {
  async function serve(h: ReturnType<typeof createHarness>) {
    const server = Fastify();
    server.decorateRequest("locale", "zh-CN");
    registerDeskRoutes(server, { desk: h.desk, reads: h.reads, hub: h.hub, coalesceMs: 5, sseHeartbeatMs: 60_000 });
    await server.listen({ port: 0, host: "127.0.0.1" });
    const address = server.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return { server, base: `http://127.0.0.1:${String(port)}` };
  }

  it("看过 / 标未读 / 全部已读；打开子会话不算看过上级", async () => {
    const h = createHarness();
    h.createSession("lead");
    h.createSession("worker", { parent: "lead", relation: "delegate" });
    const { server } = await serve(h);
    try {
      let response = await server.inject({ method: "PUT", url: "/api/v1/sessions/lead/unread", payload: { unread: true } });
      expect(response.statusCode).toBe(204);
      expect(h.reads.get("lead")?.unread).toBe(true);

      response = await server.inject({ method: "POST", url: "/api/v1/sessions/worker/seen" });
      expect(response.statusCode).toBe(204);
      expect(h.reads.get("lead")?.unread).toBe(true);

      response = await server.inject({ method: "POST", url: "/api/v1/desk/seen-all" });
      expect(response.json()).toEqual({ sessionIds: ["lead"] });
      expect(h.reads.get("lead")?.unread).toBe(false);

      response = await server.inject({ method: "GET", url: "/api/v1/desk" });
      expect((response.json() as { items: unknown[] }).items).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("状态流：先发快照，之后发单项更新、提醒与「需要我」变化", async () => {
    const h = createHarness();
    const a = h.createSession("a");
    const { server, base } = await serve(h);
    const abort = new AbortController();
    try {
      const response = await fetch(`${base}/api/v1/desk/events`, { signal: abort.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const readUntil = async (needle: string) => {
        while (!text.includes(needle)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("stream ended");
          text += decoder.decode(chunk.value);
        }
      };
      await readUntil("event: desk.snapshot");
      h.turn(a, "turn.started");
      h.turn(a, "turn.completed", "completed", 2_000);
      h.hub.publish({ type: "attention" });
      await readUntil("event: desk.alert");
      await readUntil("event: attention.changed");
      expect(text).toContain("event: desk.item");
      expect(text.indexOf("event: desk.item")).toBeLessThan(text.indexOf("event: desk.alert"));
      expect(text).toContain('"key":"finish:');
    } finally {
      abort.abort();
      await server.close();
    }
  });
});
