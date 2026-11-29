import { afterEach, describe, expect, it } from "vitest";
import type { EventEnvelope, JsonValue, RuntimeInput, RuntimeRegistry } from "@suduo/client-contracts";
import { LeadNudge } from "../src/application/collab/lead-nudge.js";
import type { ProjectedRound } from "../src/application/context/session-projection.js";
import type { EventLedger } from "../src/application/event-ledger.js";
import { combineTurnNotes, MessageService } from "../src/application/message-service.js";
import type { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import type { SessionRecord } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

/** 分工优先级与零派工提醒（4.2 第一条消息的分工提醒、4.3 零派工提醒）。 */

function record(patch: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "s1",
    projectId: "p1",
    title: "人才库",
    state: "active",
    kind: "normal",
    locale: "zh-CN",
    agentId: "claude-code",
    workMode: "lead",
    workerAgentIds: ["codex", "agy"],
    ...patch,
  } as unknown as SessionRecord;
}

function round(files: number): ProjectedRound {
  return {
    index: 1,
    seq: 1,
    startedAt: 1,
    userText: "",
    attachmentCount: 0,
    status: "completed",
    error: null,
    answer: "done",
    commands: [],
    tools: [],
    files: Array.from({ length: files }, (_, index) => ({ path: `src/${String(index)}.ts`, kind: "update" as const, diff: "" })),
    webSearches: [],
  };
}

function completed(sessionId = "s1", status: string | null = "completed"): EventEnvelope<string, JsonValue> {
  return { seq: 1, eventId: "e", sessionId, source: "test", type: "turn.completed", payload: status === null ? {} : { turn: { id: "t", status } }, threadRef: null, turnRef: null, ts: 1 } as unknown as EventEnvelope<string, JsonValue>;
}

function nudge(options: { session?: SessionRecord | null; delegations?: number; files?: number } = {}) {
  const state = { session: options.session === undefined ? record() : options.session, delegations: options.delegations ?? 0, files: options.files ?? 2 };
  const service = new LeadNudge({
    sessions: { getById: (id) => (id === state.session?.id ? state.session : null) },
    delegations: { listByParent: () => Array.from({ length: state.delegations }, () => ({})) },
    rounds: () => [round(0), round(state.files)],
  });
  return { service, state };
}

describe("零派工提醒", () => {
  it("主理 + 执行的会话一轮结束、主理自己改了文件、一次都没派过：下次说话附一句，带执行 Agent 的名字；附过就不再提", () => {
    const { service } = nudge();
    service.onEvent(completed());
    const note = service.pendingNote("s1", "zh-CN");
    expect(note?.text).toBe(
      "[SuDuo 提示：本会话的分工是主理 + 执行（执行 Agent：Codex、Antigravity CLI），上一轮你自己改了文件，到现在一次都没派过工。如果是任务不适合派、或项目规则有冲突，在回复里向用户说一句原因；否则接下来执行类的活派给执行 Agent。先答用户这条消息里的事。]",
    );
    // 回合还没开起来之前再问，还是这一句（同一条消息并发的另一个读法）。
    expect(service.pendingNote("s1", "zh-CN")?.text).toBe(note?.text);
    note!.delivered();
    expect(service.pendingNote("s1", "zh-CN")).toBeNull();
    service.onEvent(completed());
    expect(service.pendingNote("s1", "zh-CN")).toBeNull();
  });

  it("英文会话附英文", () => {
    const { service } = nudge({ session: record({ locale: "en" }) });
    service.onEvent(completed());
    expect(service.pendingNote("s1", "en")?.text).toContain("worker agents: Codex, Antigravity CLI");
  });

  it("不提的情形：派过工、没改文件、单独做、回合被打断或失败、不是普通会话、会话不活跃", () => {
    const delegated = nudge({ delegations: 1 });
    delegated.service.onEvent(completed());
    expect(delegated.service.pendingNote("s1", "zh-CN")).toBeNull();

    const noFiles = nudge({ files: 0 });
    noFiles.service.onEvent(completed());
    expect(noFiles.service.pendingNote("s1", "zh-CN")).toBeNull();

    const solo = nudge({ session: record({ workMode: null, workerAgentIds: [] }) });
    solo.service.onEvent(completed());
    expect(solo.service.pendingNote("s1", "zh-CN")).toBeNull();

    const interrupted = nudge();
    interrupted.service.onEvent(completed("s1", "interrupted"));
    interrupted.service.onEvent(completed("s1", "failed"));
    expect(interrupted.service.pendingNote("s1", "zh-CN")).toBeNull();

    const room = nudge({ session: record({ kind: "room_task" }) });
    room.service.onEvent(completed());
    expect(room.service.pendingNote("s1", "zh-CN")).toBeNull();

    const archived = nudge({ session: record({ state: "archived" as SessionRecord["state"] }) });
    archived.service.onEvent(completed());
    expect(archived.service.pendingNote("s1", "zh-CN")).toBeNull();
  });

  it("回合结束时的 payload 没写状态也算正常结束", () => {
    const { service } = nudge();
    service.onEvent(completed("s1", null));
    expect(service.pendingNote("s1", "zh-CN")).not.toBeNull();
  });

  it("该提之后关掉了分工、或已经派了：不提；中途刚打开分工、这一条要附完整主理说明：也不提，且以后不再提", () => {
    const off = nudge();
    off.service.onEvent(completed());
    off.state.session = record({ workMode: null, workerAgentIds: [] });
    expect(off.service.pendingNote("s1", "zh-CN")).toBeNull();

    const late = nudge();
    late.service.onEvent(completed());
    late.state.delegations = 1;
    expect(late.service.pendingNote("s1", "zh-CN")).toBeNull();

    const briefPending = nudge();
    briefPending.service.onEvent(completed());
    briefPending.state.session = record({ leadBriefState: "pending_on" });
    expect(briefPending.service.pendingNote("s1", "zh-CN")).toBeNull();
    briefPending.state.session = record();
    briefPending.service.onEvent(completed());
    expect(briefPending.service.pendingNote("s1", "zh-CN")).toBeNull();
  });
});

describe("几条提示合成一段", () => {
  it("都没有 = 没有；只有一条原样给；两条用空行隔开、送达各记一次", () => {
    expect(combineTurnNotes([null, null])).toBeNull();
    const delivered: string[] = [];
    const a = { text: "A", delivered: () => delivered.push("a") };
    const b = { text: "B", delivered: () => delivered.push("b") };
    expect(combineTurnNotes([null, a])).toBe(a);
    const both = combineTurnNotes([a, null, b]);
    expect(both?.text).toBe("A\n\nB");
    both!.delivered();
    expect(delivered).toEqual(["a", "b"]);
  });
});

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function messageSetup(options: { lead?: boolean; briefPending?: boolean; locale?: "zh-CN" | "en" } = {}) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const project = projects.create({ name: "p", rootPath: "/tmp/suduo-lead-nudge", rootPathKey: "/tmp/suduo-lead-nudge" });
  const session = sessions.create({ projectId: project.id, title: "人才库", state: "active", agentId: "claude-code", locale: options.locale ?? "zh-CN" });
  if (options.lead === true) sessions.setWorkMode(session.id, "lead", ["codex"], options.briefPending === true ? "pending_on" : null);
  threads.attach({
    sessionId: session.id,
    threadRef: { runtimeId: "claude", runtimeKind: "claude", threadId: "thread-1" },
    role: "primary",
    ordinal: 0,
    primary: true,
    metadata: {},
  });
  const inputs: RuntimeInput[][] = [];
  const appended: JsonValue[] = [];
  const runtimes = {
    get: () => ({
      startTurn: async (input: { input: RuntimeInput[] }) => {
        inputs.push(input.input);
        return { turnRef: { threadId: "thread-1", turnId: "turn-1" }, acceptedAt: 1 };
      },
    }),
  } as unknown as RuntimeRegistry;
  const service = new MessageService(
    projects,
    sessions,
    threads,
    runtimes,
    { ensureReadyOrRebuild: async () => null } as unknown as RuntimeSupervisor,
    {
      append: (input: { event: { payload: JsonValue } }) => {
        appended.push(input.event.payload);
        return { seq: 1 };
      },
    } as unknown as EventLedger,
    null,
  );
  const texts = (index: number) => (inputs[index] ?? []).map((item) => (item.type === "text" ? item.text : "")).join("\n");
  return { service, sessions, session, inputs, appended, texts };
}

describe("第一条消息的分工提醒", () => {
  it("主理 + 执行的会话：第一条消息后面附一行分工提醒，账本里的消息照原样；第二条起不附", async () => {
    const context = messageSetup({ lead: true });
    await context.service.send(context.session.id, { content: [{ type: "text", text: "做人才匹配页" }] }, "k1");
    expect(context.inputs[0]).toEqual([
      { type: "text", text: "做人才匹配页" },
      { type: "text", text: "[SuDuo：本会话的分工是主理 + 执行，执行 Agent：Codex。执行类的活派给他们；分工细则见开场说明，它优先于仓库里 CLAUDE.md 等文件里「独立完成」「不派工」之类的话。]" },
    ]);
    expect(JSON.stringify(context.appended)).not.toContain("SuDuo：本会话的分工");
    // 测试里的假账本不记最后一句话：手动记上，相当于第一条消息已经发过了。
    context.sessions.recordLastMessage(context.session.id, { role: "user", text: "做人才匹配页", seq: 1, ts: 1 });
    await context.service.send(context.session.id, { content: [{ type: "text", text: "继续" }] }, "k2");
    expect(context.inputs[1]).toEqual([{ type: "text", text: "继续" }]);
  });

  it("单独做的会话不附；中途刚打开分工的那一条附的是完整主理说明，不再附这一行", async () => {
    const solo = messageSetup();
    await solo.service.send(solo.session.id, { content: [{ type: "text", text: "你好" }] }, "k1");
    expect(solo.inputs[0]).toEqual([{ type: "text", text: "你好" }]);

    const pending = messageSetup({ lead: true, briefPending: true });
    await pending.service.send(pending.session.id, { content: [{ type: "text", text: "开始" }] }, "k1");
    expect(pending.texts(0)).toContain("# 分工：主理 + 执行");
    expect(pending.texts(0)).not.toContain("[SuDuo：本会话的分工");
  });

  it("英文会话附英文", async () => {
    const context = messageSetup({ lead: true, locale: "en" });
    await context.service.send(context.session.id, { content: [{ type: "text", text: "build the matching page" }] }, "k1");
    expect(context.texts(0)).toContain("[SuDuo: this session's roles are lead + workers; worker agents: Codex.");
  });
});
