import { afterEach, describe, expect, it } from "vitest";
import type { EventEnvelope, JsonValue, ReviewDto, RuntimeApprovalMode, SessionDto } from "@suduo/client-contracts";
import { AgentProfileService } from "../src/application/collab/agent-profile-service.js";
import { inScope, isDependencyFile, measureFacts } from "../src/application/collab/delegation-facts.js";
import { DelegationService } from "../src/application/collab/delegation-service.js";
import { DelegationTools } from "../src/application/collab/delegation-tools.js";
import { leadBrief, leadFirstTurnNote, leadWorkers, withLeadBrief } from "../src/application/collab/lead-brief.js";
import type { ProjectedRound } from "../src/application/context/session-projection.js";
import { EventBroker } from "../src/application/event-broker.js";
import { stableClientTurnId } from "../src/application/message-service.js";
import { toolServerTools } from "../src/application/runtime-supervisor.js";
import { messagesFor } from "../src/i18n/messages/index.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { AgentProfileRepository } from "../src/infrastructure/db/repositories/agent-profile-repository.js";
import { DelegationRepository } from "../src/infrastructure/db/repositories/delegation-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";

/**
 * 主理与执行（ADR-0029，技术设计第四节）：派工单、交回单、核实结果、验收结论、委派记录、画像、分工。
 */

const closers: Array<() => void> = [];
afterEach(async () => {
  // 让收尾的定时器（自动交回、再请一次结论）先跑完，再关库。
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  for (const close of closers.splice(0)) close();
});

function round(patch: Partial<ProjectedRound> = {}): ProjectedRound {
  return { index: 1, seq: 1, startedAt: 1, userText: "", attachmentCount: 0, status: "completed", error: null, answer: null, commands: [], tools: [], files: [], webSearches: [], ...patch };
}

const ROOT = "/tmp/suduo-acceptance";

function setup(options: { lead?: boolean; model?: string | null } = {}) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const delegations = new DelegationRepository(database);
  const profileRepository = new AgentProfileRepository(database);
  const project = projects.create({ name: "订单中心", rootPath: ROOT, rootPathKey: ROOT });
  const parent = sessions.create({ projectId: project.id, title: "导出对账单", state: "active", agentId: "claude-code", approvalMode: "auto" });
  if (options.lead === true) sessions.setWorkMode(parent.id, "lead", ["codex"]);
  const broker = new EventBroker();
  const sent: Array<{ sessionId: string; text: string }> = [];
  const childModels: Array<{ model: string | null; reasoningEffort: string | null }> = [];
  const rounds = new Map<string, ProjectedRound[]>();
  const running = new Set<string>();
  /** 指向委派的评审（测试里直接往里放）。 */
  const reviewList: ReviewDto[] = [];
  let clock = 1_000;
  const profiles = new AgentProfileService({
    repository: profileRepository,
    agents: () => [
      { id: "codex", displayName: "Codex", version: "0.159.2" },
      { id: "claude-code", displayName: "Claude Code", version: "2.1.0" },
      { id: "opencode", displayName: "OpenCode", version: null },
    ],
    resolveModel: (agentId) => ({ model: agentId === "codex" ? (options.model === undefined ? "model-b" : options.model) : null, effort: agentId === "codex" ? "high" : null }),
    projectName: (projectId) => projects.getById(projectId)?.name ?? null,
    now: () => (clock += 1),
  });
  const service = new DelegationService({
    delegations,
    sessions,
    threads: { getPrimary: (sessionId) => ({ id: "binding-" + sessionId, threadRef: { runtimeId: "r", runtimeKind: "codex", threadId: "t-" + sessionId } }) as never },
    approvals: { countPendingBySession: () => 0 },
    ledger: { append: () => ({ seq: 1 }) as never } as never,
    broker,
    messages: {
      send: async (sessionId, input) => {
        const first = input.content[0];
        sent.push({ sessionId, text: first?.type === "text" ? first.text : "" });
        return { turnRef: { turnId: "turn-x" } };
      },
    },
    clientTurnId: stableClientTurnId,
    mergesIntoRunningTurn: () => false,
    interrupt: async () => undefined,
    scheduler: { sessionRunning: (sessionId) => running.has(sessionId), cancel: () => true, queuePosition: () => null },
    rounds: (sessionId) => rounds.get(sessionId) ?? [],
    createChild: async ({ parent: source, agentId, task, model, reasoningEffort }: { parent: { id: string; projectId: string }; agentId: string; approvalMode: RuntimeApprovalMode; task: string; model?: string; reasoningEffort?: string }) => {
      childModels.push({ model: model ?? null, reasoningEffort: reasoningEffort ?? null });
      const child = sessions.create({ projectId: source.projectId, title: task, state: "active", agentId, graph: { parentSessionId: source.id, rootSessionId: source.id, relation: "delegate" } });
      return { id: child.id } as SessionDto;
    },
    agentProblem: () => null,
    agentName: (agentId) => ({ codex: "Codex", "claude-code": "Claude Code", opencode: "OpenCode" })[agentId] ?? agentId,
    profiles,
    reviews: { listByDelegation: (delegationId) => reviewList.filter((review) => review.delegationId === delegationId) },
    workspaceRoot: () => ROOT,
    recordContext: () => ({ projectName: "订单中心", requirementLabel: "REQ-120 导出对账单" }),
    now: () => (clock += 1),
    log: () => undefined,
  });
  const finish = (childId: string) =>
    broker.publish({ seq: 1, eventId: "e", sessionId: childId, source: "test", type: "turn.completed", payload: { turn: { id: "turn-x", status: "completed" } }, threadRef: null, turnRef: { threadId: "t", turnId: "turn-x" }, ts: 1 } as unknown as EventEnvelope<string, JsonValue>);
  const interrupt = (childId: string) =>
    broker.publish({ seq: 1, eventId: "i", sessionId: childId, source: "test", type: "turn.interrupted", payload: { turn: { id: "turn-x", status: "interrupted" } }, threadRef: null, turnRef: { threadId: "t", turnId: "turn-x" }, ts: 1 } as unknown as EventEnvelope<string, JsonValue>);
  const parentTurnEnded = () => {
    running.delete(parent.id);
    broker.publish({ seq: 2, eventId: "p", sessionId: parent.id, source: "test", type: "turn.completed", payload: {}, threadRef: null, turnRef: null, ts: 1 } as unknown as EventEnvelope<string, JsonValue>);
  };
  const flush = async () => {
    for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const tools = new DelegationTools({
    service,
    agents: () => [{ id: "codex", displayName: "Codex", runtimeAvailable: true, enabled: true, status: "ready" } as never],
    usage: () => ({ running: 0, queued: 0 }),
    profiles,
    projectOf: () => project.id,
    sessionWorkMode: (sessionId) => {
      const current = sessions.getById(sessionId);
      if (current === null) return null;
      return current.workMode === "lead" && (current.workerAgentIds?.length ?? 0) > 0
        ? { workMode: "lead", workerAgentIds: current.workerAgentIds ?? [] }
        : { workMode: "solo", workerAgentIds: [] };
    },
  });
  const ctx = (sessionId: string, extra: Record<string, unknown> = {}) => ({ sessionId, locale: "zh-CN", ...extra }) as never;
  const textOf = (result: { contentItems: Array<{ type: string; text?: string }> }) => result.contentItems.map((item) => item.text ?? "").join("\n");
  return { database, service, sessions, delegations, profiles, profileRepository, project, parent, sent, childModels, rounds, running, reviewList, finish, interrupt, parentTurnEnded, flush, tools, ctx, textOf };
}

const BRIEF = {
  taskType: "implement" as const,
  scope: ["server/src/export/**"],
  notDo: ["不加新依赖"],
  acceptance: ["按账期导出 CSV", "空账期返回只有表头的文件"],
  verify: ["pnpm test export"],
  references: ["server/src/export/index.ts"],
};

/** 派一次、交回、做完：改了范围内 1 个、范围外 1 个、依赖清单 1 个；核实命令退出码按参数。 */
async function delegated(context: ReturnType<typeof setup>, options: { exitCode?: number; submit?: boolean } = {}) {
  const delegation = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "实现导出接口", origin: "agent", brief: BRIEF });
  const child = delegation.childSessionId!;
  context.rounds.set(child, [
    round({
      answer: "做完了",
      commands: [{ command: 'bash -lc "pnpm test export"', exitCode: options.exitCode ?? 0, output: "" }],
      files: [
        { path: `${ROOT}/server/src/export/statement.ts`, kind: "add", diff: "a\nb\n" },
        { path: "server/src/http/retry.ts", kind: "add", diff: "x\n" },
        { path: "package.json", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" },
      ],
    }),
  ]);
  if (options.submit !== false) {
    context.service.submit(child, {
      summary: "实现了导出",
      criteria: [{ index: 1, status: "done", evidence: "statement.ts" }, { index: 2, status: "done", evidence: "" }],
      notDone: [],
      deviations: ["加了重试封装"],
      assumptions: [],
      commands: [{ command: "pnpm test export", passed: true }],
    });
  }
  context.finish(child);
  return { id: delegation.id, child };
}

describe("核实结果（measureFacts）", () => {
  it("范围：通配跨目录、不带通配按「等于或在它下面」", () => {
    expect(inScope("server/src/export/a/b.ts", ["server/src/export/**"])).toBe(true);
    expect(inScope("server/src/exports.ts", ["server/src/export/**"])).toBe(false);
    expect(inScope("server/src/export/a.ts", ["server/src/export"])).toBe(true);
    expect(inScope("server/src/export.ts", ["server/src/export"])).toBe(false);
    expect(inScope("web/a.test.ts", ["**/*.test.ts"])).toBe(true);
    expect(inScope("a.test.ts", ["**/*.test.ts"])).toBe(true);
    expect(inScope("web/src/a.ts", ["web/*.ts"])).toBe(false);
    expect(inScope("./README.md", ["README.md"])).toBe(true);
  });

  it("依赖清单按文件名认", () => {
    expect(isDependencyFile("client/package.json")).toBe(true);
    expect(isDependencyFile("pnpm-lock.yaml")).toBe(true);
    expect(isDependencyFile("src/package.ts")).toBe(false);
  });

  it("核实命令和别的命令连在一起（管道、||、;）：退出码不一定是它的，不当通过；只是把它当文字打出来的不算跑过", () => {
    const facts = (command: string, exitCode: number) =>
      measureFacts({
        brief: { taskType: "implement", scope: [], notDo: [], acceptance: ["a"], verify: ["pnpm test export"], references: [] },
        rounds: [round({ commands: [{ command, exitCode, output: "" }] })],
        submission: { summary: "", criteria: [{ index: 1, status: "done", evidence: "" }], notDone: [], deviations: [], assumptions: [], commands: [{ command: "pnpm test export", passed: true }], submittedAt: 1 },
        workspaceRoot: null,
        text: { claimedPassed: (name, code) => `${name}:${String(code)}`, allDoneButFailed: (name) => name },
      });
    expect(facts("/bin/zsh -lc 'pnpm test export'", 0).commands[0]).toMatchObject({ result: "passed" });
    expect(facts("cd client && pnpm test export", 0).commands[0]).toMatchObject({ result: "passed" });
    expect(facts("pnpm test export 2>&1 | tail -20", 0).commands[0]).toMatchObject({ result: "unclear" });
    expect(facts("pnpm test export || true", 0).commands[0]).toMatchObject({ result: "unclear" });
    expect(facts("pnpm test export; echo done", 1).commands[0]).toMatchObject({ result: "unclear" });
    expect(facts('echo "pnpm test export"', 0).commands[0]).toMatchObject({ result: "not_seen" });
    // 不确定的不拿来说「自述对不上」。
    expect(facts("pnpm test export; echo done", 1).mismatches).toEqual([]);
    expect(facts("pnpm test export", 1).mismatches).toEqual(["pnpm test export:1"]);
  });

  it("没写范围不查超范围；没写命令没有命令结果；没交回标出来", () => {
    const facts = measureFacts({
      brief: null,
      rounds: [round({ files: [{ path: "a.ts", kind: "update", diff: "@@\n+1\n" }] })],
      submission: null,
      workspaceRoot: null,
      text: { claimedPassed: () => "", allDoneButFailed: () => "" },
    });
    expect(facts).toMatchObject({ scopeChecked: false, outOfScope: 0, commands: [], structuredSubmission: false, additions: 1, deletions: 0 });
  });
});

describe("派工单与交回", () => {
  it("第一条消息：任务、派工单各段、派工须知、交回要求；记下派工时的模型", async () => {
    const context = setup();
    context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: "只在系统边界校验输入。" });
    context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: "别的项目的须知。", projectId: "other-project" });
    context.profiles.createEntry("codex", { modelKey: "model-a", kind: "notice", content: "旧模型的须知。" });
    const delegation = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "实现导出接口", origin: "agent", brief: BRIEF });
    const text = context.sent[0]!.text;
    expect(text.startsWith("实现导出接口")).toBe(true);
    for (const piece of ["任务类型：实现", "- server/src/export/**", "- 不加新依赖", "1. 按账期导出 CSV", "- pnpm test export", "来自 SuDuo 的派工须知", "- 只在系统边界校验输入。", "suduo_delegate_submit"]) {
      expect(text).toContain(piece);
    }
    expect(text).not.toContain("别的项目的须知");
    expect(text).not.toContain("旧模型的须知");
    expect(delegation).toMatchObject({ modelKey: "model-b", notice: ["只在系统边界校验输入。"], brief: { taskType: "implement" }, autoHandback: false });
  });

  it("什么都没填：与原来一样只有任务说明（R3）", async () => {
    const context = setup();
    const delegation = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "跑一下测试", origin: "user" });
    expect(context.sent[0]!.text).toBe("跑一下测试");
    expect(delegation.brief).toBeNull();
  });

  it("拿不到模型名：按命令行版本分；版本也没有记 unknown", async () => {
    const context = setup({ model: null });
    expect((await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "a", origin: "agent" })).modelKey).toBe("cli:0.159.2");
    expect(context.profiles.modelKey("opencode").modelKey).toBe("unknown");
  });

  it("子会话的运行时报了实际的模型：委派与记录按它记；之后派给这家 Agent 也先按它估计", async () => {
    const context = setup({ model: null });
    const { id, child } = await delegated(context);
    expect(context.service.get(id).modelKey).toBe("cli:0.159.2");
    const threadId = "thread-" + child;
    context.database
      .prepare("INSERT INTO events (event_id, session_id, source, type, payload_json, ts, created_at) VALUES (@eventId, @sessionId, 'test', 'thread.settings-updated', @payload, 1, 1)")
      .run({ eventId: "model-" + child, sessionId: child, payload: JSON.stringify({ threadId, threadSettings: { model: "model-c", effort: "high" } }) });
    const adopted = await context.service.verdict(id, { verdict: "adopt", by: "agent" });
    expect(adopted.modelKey).toBe("model-c");
    expect(context.profiles.records({})).toMatchObject([{ modelKey: "model-c", reasoningEffort: "high" }]);
    // 先下过一次结论（那时记的还是估计的模型），之后报上来了：记录也改成实际的。
    const early = await delegated(context);
    context.database.prepare("DELETE FROM events WHERE session_id = @child").run({ child });
    await context.service.verdict(early.id, { verdict: "adopt", by: "agent" });
    context.database
      .prepare("INSERT INTO events (event_id, session_id, source, type, payload_json, ts, created_at) VALUES (@eventId, @sessionId, 'test', 'thread.settings-updated', @payload, 2, 2)")
      .run({ eventId: "model-" + early.child, sessionId: early.child, payload: JSON.stringify({ threadId, threadSettings: { model: "model-d" } }) });
    await context.service.verdict(early.id, { verdict: "takeover", by: "user" });
    expect(context.profiles.records({}).find((record) => record.id === early.id)).toMatchObject({ modelKey: "model-d", verdict: "takeover" });
    context.database.prepare("DELETE FROM events WHERE session_id = @child").run({ child: early.child });
    context.database
      .prepare("INSERT INTO events (event_id, session_id, source, type, payload_json, ts, created_at) VALUES (@eventId, @sessionId, 'test', 'thread.settings-updated', @payload, 3, 3)")
      .run({ eventId: "model-again-" + child, sessionId: child, payload: JSON.stringify({ threadId, threadSettings: { model: "model-c", effort: "high" } }) });
    // 这家 Agent 最近一个跟随默认的会话用的就是它：下一次派工、画像页都先按这个模型。
    expect(context.profiles.modelKey("codex")).toMatchObject({ modelKey: "model-c", effort: "high" });
    expect(context.profiles.profile("codex").currentModelKey).toBe("model-c");
  });

  it("主理 + 执行的会话默认自动交回；说了不交回就不交回", async () => {
    const context = setup({ lead: true });
    expect((await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "a", origin: "agent" })).autoHandback).toBe(true);
    expect((await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "b", origin: "agent", autoHandback: false })).autoHandback).toBe(false);
  });

  it("做完：SuDuo 量的排最前，交回单标自述，末尾请下结论（R2）", async () => {
    const context = setup();
    const { id } = await delegated(context);
    const done = context.service.get(id);
    expect(done.facts).toMatchObject({
      scopeChecked: true,
      outOfScope: 2,
      newFiles: 2,
      dependencyChanged: true,
      additions: 4,
      deletions: 1,
      commands: [{ command: "pnpm test export", result: "passed", exitCode: 0 }],
      structuredSubmission: true,
      mismatches: [],
    });
    // 运行时上报的绝对路径换成项目内的相对路径。
    expect(done.facts!.files.map((file) => [file.path, file.outOfScope, file.dependency])).toEqual([
      ["server/src/export/statement.ts", false, false],
      ["server/src/http/retry.ts", true, false],
      ["package.json", true, true],
    ]);
    const text = context.service.resultText(context.delegations.getById(id)!, messagesFor("zh-CN"));
    const order = ["[核实结果 · SuDuo 量的", "超出范围 2 个：server/src/http/retry.ts、package.json", "依赖清单有改动：package.json", "子会话里跑过，通过", "[交回单 · 子会话自述]", "1. [做到] 按账期导出 CSV", "偏离派工单的：", "[子会话的最终回答]", "suduo_delegate_verdict"].map((piece) => text.indexOf(piece));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("交回单说通过、看到的退出码非 0：标「自述对不上」", async () => {
    const context = setup();
    const { id } = await delegated(context, { exitCode: 1 });
    const facts = context.service.get(id).facts!;
    expect(facts.commands[0]).toMatchObject({ result: "failed", exitCode: 1 });
    expect(facts.mismatches).toEqual(["交回单说 pnpm test export 通过，看到的退出码是 1"]);
  });

  it("没调用交回工具：标「没有结构化交回」，没答复的验收标准不编造", async () => {
    const context = setup();
    const { id } = await delegated(context, { submit: false });
    expect(context.service.get(id).facts!.structuredSubmission).toBe(false);
    expect(context.service.resultText(context.delegations.getById(id)!, messagesFor("zh-CN"))).toContain("没有结构化交回");
  });

  it("做完之后补交回单也收，并重新量一次", async () => {
    const context = setup();
    const { id, child } = await delegated(context, { submit: false });
    context.service.submit(child, { summary: "补交", criteria: [], notDone: [], deviations: [], assumptions: [], commands: [] });
    expect(context.service.get(id)).toMatchObject({ submission: { summary: "补交" }, facts: { structuredSubmission: true } });
  });
});

describe("验收结论", () => {
  it("采用：记结论、写委派记录（项目、需求、模型、核实摘要）", async () => {
    const context = setup();
    const { id } = await delegated(context);
    const done = await context.service.verdict(id, { verdict: "adopt", by: "agent" });
    expect(done).toMatchObject({ verdict: "adopt", verdictBy: "agent", status: "completed", reworkRounds: 0 });
    expect(context.profiles.records({ agentId: "codex" })).toMatchObject([
      {
        id,
        agentName: "Codex",
        modelKey: "model-b",
        reasoningEffort: "high",
        agentVersion: "0.159.2",
        projectName: "订单中心",
        requirementLabel: "REQ-120 导出对账单",
        sessionTitle: "导出对账单",
        taskType: "implement",
        dirMode: "shared",
        verdict: "adopt",
        verdictBy: "agent",
        facts: { outOfScope: 2, dependencyChanged: true, commands: "passed", structuredSubmission: true, mismatch: false },
        additions: 4,
        deletions: 1,
        excluded: false,
      },
    ]);
  });

  it("返工：问题清单发回同一个子会话，轮数加一，回到运行中；再做完后等新的结论，上一轮的问题算处理过", async () => {
    const context = setup();
    const { id, child } = await delegated(context);
    const reworking = await context.service.verdict(id, {
      verdict: "rework",
      by: "agent",
      issues: [{ category: "out_of_scope", file: "server/src/http/retry.ts", problem: "新增了没要求的重试封装，删掉。" }, { category: "over_defensive", file: "server/src/export/statement.ts", line: "85-88", problem: "调用方已经保证参数有值。", suggestion: "去掉这几行校验" }],
    });
    expect(reworking).toMatchObject({ status: "running", verdict: "rework", reworkRounds: 1 });
    const message = context.sent.at(-1)!;
    expect(message.sessionId).toBe(child);
    expect(message.text).toContain("返工（第 1 轮）");
    expect(message.text).toContain("1. [超出范围] server/src/http/retry.ts 新增了没要求的重试封装，删掉。");
    expect(message.text).toContain("2. [过度防御] server/src/export/statement.ts:85-88 调用方已经保证参数有值。 建议：去掉这几行校验");
    expect(context.profiles.records({})[0]).toMatchObject({ verdict: "rework", reworkRounds: 1 });

    context.finish(child);
    const again = context.service.get(id);
    expect(again).toMatchObject({ status: "completed", verdict: null, reworkRounds: 1 });
    expect(again.issues.map((issue) => issue.addressed)).toEqual([true, true]);

    await context.service.verdict(id, { verdict: "adopt", by: "agent" });
    expect(context.profiles.records({})).toMatchObject([{ verdict: "adopt", reworkRounds: 1, issues: [{ category: "out_of_scope" }, { category: "over_defensive" }] }]);
  });

  it("返工满 2 轮：结果里提示考虑接手（R16，只提示）", async () => {
    const context = setup();
    const { id, child } = await delegated(context);
    for (let turn = 0; turn < 2; turn += 1) {
      await context.service.verdict(id, { verdict: "rework", by: "agent", issues: [{ category: "defect", problem: "还有问题" }] });
      context.finish(child);
    }
    expect(context.service.resultText(context.delegations.getById(id)!, messagesFor("zh-CN"))).toContain("已经返工 2 轮，考虑自己接手");
  });

  it("人的结论盖过主理 Agent 的；人采用时没改的问题记为「采用时未改」（R6）", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "discard", by: "agent", issues: [{ category: "over_design", problem: "为单一条件做了通用构造器" }] });
    const adopted = await context.service.verdict(id, { verdict: "adopt", by: "user" });
    expect(adopted).toMatchObject({ verdict: "adopt", verdictBy: "user", issues: [{ category: "over_design", phase: "unresolved", by: "agent" }] });
    expect(context.profiles.records({})).toMatchObject([{ verdict: "adopt", verdictBy: "user", issues: [{ phase: "unresolved" }] }]);
  });

  it("还在跑：人下结论先把它停下，之后子回合的中断事件到了，结论还在；人也可以直接返工（排在进行中的那一轮后面）", async () => {
    const context = setup();
    const delegation = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "a", origin: "agent" });
    expect(await context.service.verdict(delegation.id, { verdict: "discard", by: "user", note: "不要了" })).toMatchObject({ status: "cancelled", verdict: "discard" });
    // 中断请求发出后，子回合的终态事件才到：收尾时不能把刚下的结论清掉。
    context.interrupt(delegation.childSessionId!);
    expect(context.service.get(delegation.id)).toMatchObject({ status: "cancelled", verdict: "discard", verdictBy: "user", verdictNote: "不要了" });
    expect(context.profiles.records({})).toMatchObject([{ verdict: "discard", verdictBy: "user" }]);

    const second = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "b", origin: "agent" });
    expect(await context.service.verdict(second.id, { verdict: "rework", by: "user", note: "顺手把注释也补上" })).toMatchObject({ status: "running", verdict: "rework", reworkRounds: 1 });
    expect(context.sent.at(-1)!.text).toContain("顺手把注释也补上");
  });

  it("返工后发起回合结束：不把上一轮的旧结果再交回一次；返工做完才交回", async () => {
    const context = setup({ lead: true });
    context.running.add(context.parent.id);
    const { id, child } = await delegated(context);
    await context.flush();
    await context.service.verdict(id, { verdict: "rework", by: "agent", issues: [{ category: "defect", problem: "空账期报错" }] });
    context.parentTurnEnded();
    await context.flush();
    expect(context.sent.filter((message) => message.sessionId === context.parent.id)).toEqual([]);
    expect(context.service.get(id)).toMatchObject({ status: "running", delivered: false });
    // 手动点「让原 Agent 继续」也一样：还在做，没有结果可交。
    await context.service.handback(id);
    expect(context.sent.filter((message) => message.sessionId === context.parent.id)).toEqual([]);

    context.finish(child);
    await context.flush();
    const handed = context.sent.filter((message) => message.sessionId === context.parent.id);
    expect(handed).toHaveLength(1);
    expect(handed[0]!.text).toContain("请验收这次委派");
    expect(context.service.get(id)).toMatchObject({ status: "completed", delivered: true, verdict: null, reworkRounds: 1 });
  });

  it("返工那一轮被停掉：上一轮的问题不算处理过，人再采用时记为「采用时未改」；返工派出时清掉上一轮的交回单", async () => {
    const context = setup();
    const { id, child } = await delegated(context);
    expect(context.service.get(id).submission).not.toBeNull();
    await context.service.verdict(id, { verdict: "rework", by: "agent", issues: [{ category: "over_defensive", problem: "多余的校验" }] });
    expect(context.service.get(id).submission).toBeNull();
    await context.service.cancel(id);
    context.interrupt(child);
    const stopped = context.service.get(id);
    expect(stopped).toMatchObject({ status: "cancelled", verdict: null, reworkRounds: 1, facts: { structuredSubmission: false } });
    expect(stopped.issues).toMatchObject([{ category: "over_defensive", addressed: false, phase: "verdict" }]);
    const adopted = await context.service.verdict(id, { verdict: "adopt", by: "user" });
    expect(adopted.issues).toMatchObject([{ category: "over_defensive", phase: "unresolved" }]);
  });

  it("人改成返工：主理 Agent 列过、还没处理的问题一起发给子会话；「派工单没写清」不发", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "adopt", by: "agent", issues: [{ category: "over_defensive", file: "a.ts", problem: "多余的校验" }, { category: "brief_unclear", problem: "派工单没说分页" }] });
    await context.service.verdict(id, { verdict: "rework", by: "user", note: "把上面那条改掉" });
    const text = context.sent.at(-1)!.text;
    expect(text).toContain("1. [过度防御] a.ts 多余的校验");
    expect(text).toContain("把上面那条改掉");
    expect(text).not.toContain("派工单没说分页");
  });

  it("人下了结论之后，主理 Agent 的结论不盖过它（R6）：告诉它人下的是什么；结果正文里也写着", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "discard", by: "user", note: "方向不对" });
    const reply = context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: id, verdict: "adopt" }));
    expect(reply).toContain("用户已经对这次委派下了结论：丢弃（方向不对）");
    expect(context.service.get(id)).toMatchObject({ verdict: "discard", verdictBy: "user" });
    expect(context.profiles.records({})).toMatchObject([{ verdict: "discard", verdictBy: "user" }]);
    const text = context.service.resultText(context.delegations.getById(id)!, messagesFor("zh-CN"));
    expect(text.startsWith("[用户已经对这次委派下了结论：丢弃。说明：方向不对。")).toBe(true);
    expect(text).not.toContain("请用 suduo_delegate_verdict 下结论");
    // 人再让它做一轮之后，是新的结果：主理 Agent 可以再下结论。
    await context.service.send(id, "再改改");
    context.finish(context.service.get(id).childSessionId!);
    expect(context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: id, verdict: "adopt" }))).toContain("已记为采用");
  });

  it("本机服务重启打断：照样量一次核实结果；返工中的「返工」结论收掉", async () => {
    const context = setup();
    const { id, child } = await delegated(context);
    await context.service.verdict(id, { verdict: "rework", by: "agent", issues: [{ category: "defect", problem: "x" }] });
    context.rounds.set(child, [round({ files: [{ path: "server/src/export/a.ts", kind: "add", diff: "a\n" }] })]);
    context.service.recoverAfterRestart();
    expect(context.service.get(id)).toMatchObject({ status: "interrupted", verdict: null, facts: { files: [{ path: "server/src/export/a.ts" }] } });
  });

  it("问题没写类别或内容：不收", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await expect(context.service.verdict(id, { verdict: "adopt", by: "agent", issues: [{ category: "nope", problem: "x" }] })).rejects.toMatchObject({ statusCode: 400 });
    // 不是对象的也按参数错误回，不是内部错误。
    await expect(context.service.verdict(id, { verdict: "adopt", by: "user", issues: [null as never] })).rejects.toMatchObject({ statusCode: 400 });
    await expect(context.service.verdict(id, { verdict: "rework", by: "agent" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("重新派：新的一次委派，标重派自，沿用派工单并附上次的问题（R23）", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "discard", by: "agent", issues: [{ category: "over_design", problem: "为单一条件做了通用构造器" }, { category: "brief_unclear", problem: "派工单没说分页" }] });
    const next = await context.service.redo(id, { note: "这次只做筛选" });
    expect(next).toMatchObject({ redoOf: id, origin: "user", brief: { taskType: "implement", verify: ["pnpm test export"] } });
    expect(next.id).not.toBe(id);
    const text = context.sent.at(-1)!.text;
    expect(text).toContain("上一次委派被指出的问题");
    expect(text).toContain("- [过度设计] 为单一条件做了通用构造器");
    // 「派工单没写清」是主理方的问题，不发给执行方。
    expect(text).not.toContain("派工单没说分页");
    expect(text).toContain("这次只做筛选");
  });

  it("发起会话删了，委派记录照留", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "adopt", by: "agent" });
    context.database.prepare("DELETE FROM sessions WHERE id = @id").run({ id: context.parent.id });
    expect(context.delegations.getById(id)).toBeNull();
    expect(context.profiles.records({})).toHaveLength(1);
  });

  it("验收面板：逐文件的 diff、标记与挂在这个文件上的问题", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "discard", by: "agent", issues: [{ category: "out_of_scope", file: "server/src/http/retry.ts", problem: "多余" }] });
    const changes = await context.service.changes(id);
    expect(changes.files.map((file) => [file.path, file.diff, file.issues.length])).toEqual([
      ["server/src/export/statement.ts", "a\nb\n", 0],
      ["server/src/http/retry.ts", "x\n", 1],
      ["package.json", "@@ -1 +1 @@\n-a\n+b\n", 0],
    ]);
  });
});

describe("工具", () => {
  it("验收：没做完不让下结论；返工要有问题；采用后回一句", async () => {
    const context = setup();
    const running = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "a", origin: "agent" });
    expect(context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: running.id, verdict: "adopt" }))).toContain("还没做完");
    const { id } = await delegated(context);
    expect(context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: id, verdict: "rework" }))).toContain("返工要列出问题");
    expect(context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: id, verdict: "nope" }))).toContain("adopt / rework / discard / takeover");
    expect(context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: id, verdict: "discard" }))).toContain("- server/src/http/retry.ts");
    expect(context.textOf(await context.tools.verdict(context.ctx(context.parent.id), { delegationId: id, verdict: "adopt" }))).toContain("已记为采用");
    // 只能操作自己发起的委派。
    expect(context.textOf(await context.tools.verdict(context.ctx("someone-else"), { delegationId: id, verdict: "adopt" }))).toContain("没有 ID 为");
  });

  it("交回：只有委派的子会话能交", async () => {
    const context = setup();
    const delegation = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "a", origin: "agent", brief: BRIEF });
    expect(context.textOf(context.tools.submit(context.ctx(context.parent.id), { summary: "x" }))).toContain("只有委派的子会话能交回");
    const reply = context.tools.submit(context.ctx(delegation.childSessionId!, { delegateChild: true }), {
      summary: " 做完了 ",
      criteria: [{ index: 1, status: "done", evidence: "a.ts" }, { index: 0, status: "done" }, { index: 2, status: "whatever" }],
      commands: [{ command: "pnpm test export", passed: true }, { passed: true }],
      notDone: ["分页", 3, " "],
    });
    expect(context.textOf(reply)).toContain("已交回");
    expect(context.service.get(delegation.id).submission).toMatchObject({
      summary: "做完了",
      criteria: [{ index: 1, status: "done", evidence: "a.ts" }, { index: 2, status: "not_done", evidence: "" }],
      commands: [{ command: "pnpm test export", passed: true }],
      notDone: ["分页"],
    });
  });

  it("列 Agent：主理 + 执行会话里勾选的每家带画像摘要（数字、档位、派工须知条数、近期问题）；单独做的会话不带；读画像全文", async () => {
    const solo = setup();
    expect(solo.textOf(solo.tools.agentList(solo.ctx(solo.parent.id)))).not.toContain("还没有委派记录");
    const context = setup({ lead: true });
    expect(context.textOf(context.tools.agentList(context.ctx(context.parent.id)))).toContain("模型 model-b · 还没有委派记录");
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "takeover", by: "agent", issues: [{ category: "over_defensive", problem: "多余的校验" }] });
    context.profiles.setTier("codex", { modelKey: "model-b", taskType: "ui", tier: "none" });
    context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: "不加没要求的兜底。" });
    const list = context.textOf(context.tools.agentList(context.ctx(context.parent.id)));
    expect(list).toContain("模型 model-b · 委派 1 次：采用 0、接手 1、丢弃 0 · 平均返工 0.0 轮");
    expect(list).toContain("监督档位：界面=不派；其余常规");
    expect(list).toContain("派工须知 1 条");
    expect(list).toContain("近期问题：过度防御=1");
    const full = context.textOf(context.tools.profileRead(context.ctx(context.parent.id), { agentId: "codex" }));
    expect(full).toContain("# Codex 的画像（模型 model-b）");
    expect(full).toContain("- 界面：不派");
    expect(full).toContain("- 实现：常规（1 次，采用 0）");
    expect(full).toContain("- 不加没要求的兜底。");
    expect(context.textOf(context.tools.profileRead(context.ctx(context.parent.id), { agentId: "nobody" }))).toContain("没有叫 nobody 的 Agent");
  });
});

describe("画像", () => {
  it("没设的档位是常规；人设档位、写条目、撤掉；按模型分开", () => {
    const context = setup();
    expect(context.profiles.profile("codex")).toMatchObject({ modelKey: "model-b", currentModelKey: "model-b", tiers: { implement: "normal", ui: "normal" }, entries: [], stats: { total: 0 } });
    context.profiles.setTier("codex", { modelKey: "model-b", taskType: "ui", tier: "none" });
    context.profiles.setTier("codex", { modelKey: "model-b", taskType: "ui", tier: "strict" });
    const entry = context.profiles.createEntry("codex", { modelKey: "model-b", kind: "observation", content: " 文档可读性差 " });
    expect(entry).toMatchObject({ content: "文档可读性差", source: "user", status: "active" });
    expect(context.profiles.profile("codex")).toMatchObject({ tiers: { ui: "strict" }, entries: [{ id: entry.id }] });
    // 另一个模型的画像是空的，但模型列表里两个都在。
    const other = context.profiles.profile("codex", "model-a");
    expect(other).toMatchObject({ modelKey: "model-a", tiers: { ui: "normal" }, entries: [] });
    expect(other.models.map((model) => model.modelKey)).toEqual(["model-b", "model-a"]);
    expect(context.profiles.updateEntry(entry.id, { status: "retired" }).status).toBe("retired");
    expect(context.profiles.fullText("codex", "zh-CN")).not.toContain("文档可读性差");
    expect(() => context.profiles.setTier("codex", { modelKey: "model-b", taskType: "nope" as never, tier: "none" })).toThrowError();
    expect(() => context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: "  " })).toThrowError();
    expect(() => context.profiles.updateEntry(entry.id, { content: 3 as never })).toThrowError(expect.objectContaining({ statusCode: 400 }));
  });

  it("派工须知最多 8 条、合计 1200 字；钉住的在前", () => {
    const context = setup();
    for (let index = 0; index < 10; index += 1) context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: `须知 ${index}` });
    const pinned = context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: "钉住的" });
    context.profiles.updateEntry(pinned.id, { pinned: true });
    const notices = context.profiles.notices("codex", "model-b", null);
    expect(notices).toHaveLength(8);
    expect(notices[0]).toBe("钉住的");
  });

  it("事后改记录：不计入画像后数字不再算它；补记的问题记为「采用后发现」（R24）", async () => {
    const context = setup();
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "adopt", by: "agent" });
    expect(context.profiles.updateRecord(id, { addIssue: { category: "defect", problem: "空账期报错" } }).issues).toMatchObject([{ category: "defect", phase: "late", by: "user" }]);
    expect(context.profiles.profile("codex").stats).toMatchObject({ total: 1, verdicts: { adopt: 1 }, issues: { defect: 1 }, byTaskType: { implement: { total: 1, adopted: 1 } } });
    expect(context.profiles.updateRecord(id, { excluded: true }).excluded).toBe(true);
    expect(context.profiles.profile("codex").stats.total).toBe(0);
    // 再下结论覆盖记录，「不计入画像」沿用，补记的问题也留着。
    await context.service.verdict(id, { verdict: "discard", by: "user", issues: [{ category: "over_design", problem: "多了一层抽象" }] });
    expect(context.profiles.records({})).toMatchObject([{ verdict: "discard", excluded: true, issues: [{ category: "over_design", phase: "verdict" }, { category: "defect", phase: "late" }] }]);
    expect(() => context.profiles.updateRecord("nope", { excluded: true })).toThrowError();
    expect(() => context.profiles.updateRecord(id, { addIssue: null as never })).toThrowError(expect.objectContaining({ statusCode: 400 }));
  });

  it("项目的默认分工：没设是单独做；主理 + 执行要有执行 Agent", () => {
    const context = setup();
    expect(context.profiles.projectWorkMode(context.project.id)).toEqual({ workMode: "solo", workerAgentIds: [] });
    expect(context.profiles.setProjectWorkMode(context.project.id, { workMode: "lead", workerAgentIds: ["codex", "codex"] })).toEqual({ workMode: "lead", workerAgentIds: ["codex"] });
    expect(context.profiles.setProjectWorkMode(context.project.id, { workMode: "lead", workerAgentIds: [] })).toEqual({ workMode: "solo", workerAgentIds: [] });
  });
});

describe("像管自己的子代理一样（7.1）", () => {
  it("结果交到手上、这一轮正常结束了还没结论：SuDuo 自动再请它下一次，只一次；人停掉的回合不再开", async () => {
    const context = setup({ lead: true });
    context.running.add(context.parent.id);
    const { id } = await delegated(context);
    // 发起 Agent 正在等：直接拿到结果。
    const waited = await context.service.wait(id, 10);
    expect(waited).toMatchObject({ finished: true, delegation: { delivered: true } });
    context.parentTurnEnded();
    await context.flush();
    const toLead = () => context.sent.filter((message) => message.sessionId === context.parent.id);
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]!.text).toContain("还没有验收结论");
    expect(toLead()[0]!.text).toContain(id);
    // 提醒过一次就不再提醒：再结束一轮也不发。
    context.parentTurnEnded();
    await context.flush();
    expect(toLead()).toHaveLength(1);

    // 另一次委派：这一轮是人停掉的，不自动再开。
    context.running.add(context.parent.id);
    const second = await delegated(context);
    await context.service.wait(second.id, 10);
    context.running.delete(context.parent.id);
    context.interrupt(context.parent.id);
    await context.flush();
    expect(toLead()).toHaveLength(1);
  });

  it("已经下了结论就不提醒；没开自动交回的委派（单独做的会话）不提醒", async () => {
    const context = setup({ lead: true });
    context.running.add(context.parent.id);
    const { id } = await delegated(context);
    await context.service.wait(id, 10);
    await context.service.verdict(id, { verdict: "adopt", by: "agent" });
    context.parentTurnEnded();
    await context.flush();
    expect(context.sent.filter((message) => message.sessionId === context.parent.id)).toEqual([]);

    const solo = setup();
    solo.running.add(solo.parent.id);
    const plain = await delegated(solo);
    await solo.service.wait(plain.id, 10);
    solo.parentTurnEnded();
    await solo.flush();
    expect(solo.sent.filter((message) => message.sessionId === solo.parent.id)).toEqual([]);
  });

  it("重启打断的委派：不自动开一轮；人下次在发起会话里说话时顺带告诉 Agent，开起来后记为已交回", async () => {
    const context = setup({ lead: true });
    const delegation = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "跑迁移", origin: "agent" });
    context.service.recoverAfterRestart();
    await context.flush();
    expect(context.sent.filter((message) => message.sessionId === context.parent.id)).toEqual([]);
    const note = context.service.pendingResults(context.parent.id, "zh-CN");
    expect(note?.text).toContain("结果还没交给你");
    expect(note?.text).toContain(`- ${delegation.id}（Codex：「跑迁移」）· 已中断`);
    expect(note?.text).toContain("suduo_delegate_wait");
    note?.delivered();
    expect(context.service.get(delegation.id).delivered).toBe(true);
    expect(context.service.pendingResults(context.parent.id, "zh-CN")).toBeNull();
    // 没开自动交回的（单独做的会话）、已取消的，不提。
    const solo = setup();
    await solo.service.start({ parentSessionId: solo.parent.id, agentId: "codex", task: "a", origin: "agent" });
    solo.service.recoverAfterRestart();
    expect(solo.service.pendingResults(solo.parent.id, "zh-CN")).toBeNull();
  });

  it("列出自己派出去的委派；派工时可以指定执行方的模型与推理强度", async () => {
    const context = setup({ lead: true });
    expect(context.textOf(context.tools.list(context.ctx(context.parent.id)))).toContain("还没有派出过委派");
    const { id } = await delegated(context);
    await context.service.verdict(id, { verdict: "rework", by: "agent", issues: [{ category: "defect", problem: "x" }] });
    const started = context.textOf(
      await context.tools.start(context.ctx(context.parent.id), { agentId: "codex", task: "批量改名", model: "model-mini", reasoningEffort: "low" }),
    );
    expect(started).toContain("已委派给 Codex");
    expect(context.childModels.at(-1)).toEqual({ model: "model-mini", reasoningEffort: "low" });
    const second = context.delegations.listByParent(context.parent.id).at(-1)!;
    expect(second).toMatchObject({ modelKey: "model-mini", reasoningEffort: "low" });
    const list = context.textOf(context.tools.list(context.ctx(context.parent.id)));
    expect(list).toContain(`- ${id} · Codex：「实现导出接口」· 运行中 · 结论：返工 · 返工 1 轮`);
    expect(list).toContain(`- ${second.id} · Codex：「批量改名」· 运行中`);
    // 只列自己派的。
    expect(context.textOf(context.tools.list(context.ctx("someone-else")))).toContain("还没有派出过委派");
  });
});

describe("升级前建的会话", () => {
  it("记下的工具清单里有委派、没有验收：续接时补上验收与读画像；没有委派的清单不动", () => {
    const metadata = (names: string[]) => ({ suDuoToolChannel: "mcp", suDuoTools: names });
    expect(toolServerTools(metadata(["suduo_requirement_get", "suduo_delegate_start", "suduo_delegate_wait"]))).toEqual([
      "suduo_requirement_get",
      "suduo_delegate_start",
      "suduo_delegate_wait",
      "suduo_delegate_verdict",
      "suduo_agent_profile_read",
      "suduo_agent_profile_update",
      "suduo_delegate_list",
      "suduo_delegate_diff",
    ]);
    const full = ["suduo_delegate_start", "suduo_delegate_verdict", "suduo_agent_profile_read", "suduo_agent_profile_update", "suduo_delegate_list", "suduo_delegate_diff"];
    expect(toolServerTools(metadata(full))).toEqual(full);
    expect(toolServerTools(metadata(["suduo_requirement_get", "suduo_delegate_submit"]))).toEqual(["suduo_requirement_get", "suduo_delegate_submit"]);
  });
});

describe("分工", () => {
  it("执行 Agent：只认配置表里有的、不含主理自己；一个都没有 = 单独做", () => {
    expect(leadWorkers({ workMode: "lead", workerAgentIds: ["codex", "claude-code", "nobody", "codex"] }, "claude-code")).toEqual(["codex"]);
    expect(leadWorkers({ workMode: "solo", workerAgentIds: ["codex"] }, "claude-code")).toEqual([]);
    expect(leadWorkers({ workMode: "lead" }, "claude-code")).toEqual([]);
  });

  it("主理说明进开场说明，带执行 Agent 的名字", () => {
    const setupWithBrief = withLeadBrief({ developerInstructions: "原来的说明" }, "zh-CN", ["codex"]);
    expect(setupWithBrief.developerInstructions).toContain("原来的说明\n\n# 分工：主理 + 执行");
    expect(setupWithBrief.developerInstructions).toContain("Codex（codex）");
    expect(leadBrief("en", ["codex"])).toContain("# Roles: lead + workers");
    expect(withLeadBrief({ developerInstructions: "x" }, "zh-CN", [])).toEqual({ developerInstructions: "x" });
  });

  it("主理说明讲清三件事：会话里选的分工优先于仓库的指令文件、执行活默认派、没派要说明且复核走评审工具（分工优先级与零派工提醒 4.1）", () => {
    const zh = leadBrief("zh-CN", ["codex"]);
    expect(zh).toContain("CLAUDE.md、AGENTS.md 等若写了「由你独立完成」「不派工」之类，以这里的分工为准");
    expect(zh).toContain("- 默认派：");
    expect(zh).not.toContain("- 门槛：");
    expect(zh).toContain("这一轮一次都没派时，说明原因");
    expect(zh).toContain("只读评审走这个工具而不是你自带的子代理");
    const en = leadBrief("en", ["codex"]);
    expect(en).toContain("the roles here take precedence");
    expect(en).toContain("- Delegate by default:");
    expect(en).toContain("If nothing was delegated this round, say why.");
    expect(en).toContain("rather than your built-in subagents");
  });

  it("第一条消息后面附的分工提醒带执行 Agent 的名字（4.2）", () => {
    expect(leadFirstTurnNote("zh-CN", ["codex", "nobody"])).toBe("[SuDuo：本会话的分工是主理 + 执行，执行 Agent：Codex、nobody。执行类的活派给他们；分工细则见开场说明，它优先于仓库里 CLAUDE.md 等文件里「独立完成」「不派工」之类的话。]");
    expect(leadFirstTurnNote("en", ["codex"])).toContain("worker agents: Codex.");
  });

  it("会话记着分工与下一条消息要附的说明", () => {
    const context = setup();
    context.sessions.setWorkMode(context.parent.id, "lead", ["codex"], "pending_on");
    expect(context.sessions.getById(context.parent.id)).toMatchObject({ workMode: "lead", workerAgentIds: ["codex"], leadBriefState: "pending_on" });
    context.sessions.clearLeadBriefState(context.parent.id);
    context.sessions.setWorkMode(context.parent.id, "lead", []);
    expect(context.sessions.getById(context.parent.id)).toMatchObject({ workMode: null, workerAgentIds: [], leadBriefState: null });
  });
});

describe("第三步：画像自己跟上", () => {
  it("suduo_agent_profile_update：带依据直接生效并说明改了什么；没依据、人写的条目各有说法；子会话调不了", async () => {
    const context = setup({ lead: true });
    const { id, child } = await delegated(context);
    await context.service.verdict(id, { verdict: "takeover", by: "agent", issues: [{ category: "over_design", problem: "自己加了重试封装" }] });
    const lead = context.ctx(context.parent.id);
    const none = context.textOf(context.tools.profileUpdate(lead, { agentId: "codex", action: "add", kind: "notice", content: "不要自己加封装层" }));
    expect(none).toContain("要带依据");
    const added = context.textOf(context.tools.profileUpdate(lead, { agentId: "codex", action: "add", kind: "notice", content: "不要自己加封装层", evidence: [id], reason: "自己加了重试封装" }));
    const entry = context.profiles.profile("codex").entries[0]!;
    expect(added).toBe(`已更新 Codex（模型 model-b）的画像：新增派工须知 [${entry.id}]。`);
    expect(entry).toMatchObject({ source: "lead", evidence: [id], categories: ["over_design"] });
    // 下一次派给它时自动附带。
    const next = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "再做一件", origin: "agent", brief: BRIEF });
    expect(next.notice).toEqual(["不要自己加封装层"]);
    // 读画像：带 ID 与最近的委派。
    const read = context.textOf(context.tools.profileRead(lead, { agentId: "codex" }));
    expect(read).toContain(`[${entry.id}]`);
    expect(read).toContain(`- ${id} · 实现 · 接手`);
    // 人写的条目：留建议。
    const mine = context.profiles.createEntry("codex", { modelKey: "model-b", kind: "notice", content: "我写的" });
    const suggested = context.textOf(context.tools.profileUpdate(lead, { agentId: "codex", action: "update", entryId: mine.id, content: "改一下", evidence: [id] }));
    expect(suggested).toContain("这条是用户写的或钉住的，你不能直接改：已替你留了一条修改建议");
    expect(context.textOf(context.tools.profileUpdate(lead, { agentId: "codex", action: "set_tier", taskType: "ui", tier: "none", evidence: [id] }))).toContain("「界面」的档位改为不派");
    expect(context.textOf(context.tools.profileUpdate(lead, { agentId: "codex", action: "nope" }))).toContain("action 只能是");
    expect(context.textOf(context.tools.profileUpdate(context.ctx(child, { delegateChild: true }), { agentId: "codex", action: "add", kind: "notice", content: "x", evidence: [id] }))).toContain("子会话");
  });

  it("试一次：用户在「不派」上点了试一次，主理 Agent 派这类任务时按试一次算；下了结论后「待试」清掉", async () => {
    const context = setup({ lead: true });
    context.profiles.setTier("codex", { modelKey: "model-b", taskType: "ui", tier: "none" });
    const tier = context.profiles.profile("codex").tierEntries[0]!;
    context.profiles.setTrial(tier.id, true);
    const listed = context.textOf(context.tools.agentList(context.ctx(context.parent.id)));
    expect(listed).toContain("用户想让它在「界面」类任务上试一次");
    // 主理 Agent 派了一个界面任务，没写 trial：照样记成试一次。
    const trial = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "做个设置页", origin: "agent", brief: { taskType: "ui" } });
    expect(trial.brief).toMatchObject({ taskType: "ui", trial: true });
    // 别的类型不算。
    const other = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "实现接口", origin: "agent", brief: { taskType: "implement" } });
    expect(other.brief?.trial).toBeUndefined();
    context.rounds.set(trial.childSessionId!, [round({ answer: "做完了" })]);
    context.finish(trial.childSessionId!);
    await context.service.verdict(trial.id, { verdict: "discard", by: "agent", issues: [{ category: "ui_look", problem: "和现有页面不一致" }] });
    expect(context.profiles.trialPending("codex", "model-b", "ui")).toBe(false);
    expect(context.profiles.profile("codex").tierEntries[0]).toMatchObject({ tier: "none", trialAt: null });
  });

  it("评审指向委派：给评审者的材料是这次委派的任务、派工单、核实结果与改动；别的会话的、没做完的拿不到", async () => {
    const context = setup({ lead: true });
    const running = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "还在做", origin: "agent", brief: BRIEF });
    expect(await context.service.reviewMaterial(context.parent.id, running.id, "zh-CN")).toBeNull();
    const { id, child } = await delegated(context);
    expect(await context.service.reviewMaterial("someone-else", id, "zh-CN")).toBeNull();
    const material = (await context.service.reviewMaterial(context.parent.id, id, "zh-CN"))!;
    expect(material).toContain(`# 委派 ${id}（Codex 做的）`);
    expect(material).toContain("实现导出接口");
    expect(material).toContain("1. 按账期导出 CSV");
    expect(material).toContain("- 不加新依赖");
    expect(material).toContain("[核实结果 · SuDuo 量的（按子会话上报的改动）]");
    expect(material).toContain("超出范围 2 个：server/src/http/retry.ts、package.json");
    expect(material).toContain("## 改动");
    expect(material).toContain("=== server/src/export/statement.ts");
    expect(material).toContain(`suduo://session/${child}`);
    // 给评审者的材料里没有催主理 Agent 下结论的话。
    expect(material).not.toContain("suduo_delegate_verdict");
  });

  it("委派卡带上指向它的评审；评审还在进行时不催主理 Agent 下结论，评审交回后那一轮结束再看", async () => {
    const context = setup({ lead: true });
    context.running.add(context.parent.id);
    const { id } = await delegated(context);
    await context.service.wait(id, 10);
    const review = { id: "r1", delegationId: id, agentName: "OpenCode", status: "running", findings: [] } as unknown as ReviewDto;
    context.reviewList.push(review);
    expect(context.service.get(id).reviews).toEqual([{ id: "r1", agentName: "OpenCode", status: "running", findings: 0, highest: null }]);
    const toLead = () => context.sent.filter((message) => message.sessionId === context.parent.id && message.text.includes("还没有验收结论"));
    // 主理 Agent 请了评审就结束了这一轮：不催。
    context.parentTurnEnded();
    await context.flush();
    expect(toLead()).toHaveLength(0);
    // 评审做完、结果交回，它那一轮结束了还是没下结论：这时再请一次。
    Object.assign(review, { status: "submitted", findings: [{ id: "f1", severity: "low" }, { id: "f2", severity: "high" }] });
    expect(context.service.get(id).reviews).toEqual([{ id: "r1", agentName: "OpenCode", status: "submitted", findings: 2, highest: "high" }]);
    context.parentTurnEnded();
    await context.flush();
    expect(toLead()).toHaveLength(1);
    // 没有评审的委派不带这个字段。
    const plain = await delegated(context);
    expect(context.service.get(plain.id).reviews).toBeUndefined();
  });

  it("下了最终结论、这次出过问题：回包末尾提醒值得记就更新画像（带委派 ID 作依据）；顺利采用、返工不提；「试一次」总是提", async () => {
    const context = setup({ lead: true });
    const lead = context.ctx(context.parent.id);
    const hint = "suduo_agent_profile_update";
    // 顺利采用：不提。
    const clean = await delegated(context);
    expect(context.textOf(await context.tools.verdict(lead, { delegationId: clean.id, verdict: "adopt" }))).not.toContain(hint);

    // 返工：还没完，不提；返工一轮后采用：提，说清返工了几轮、列了几个问题，带 ID。
    const reworked = await delegated(context);
    const sent = context.textOf(await context.tools.verdict(lead, { delegationId: reworked.id, verdict: "rework", issues: [{ category: "over_defensive", problem: "加了没要求的兜底" }] }));
    expect(sent).not.toContain(hint);
    context.finish(reworked.child);
    const adopted = context.textOf(await context.tools.verdict(lead, { delegationId: reworked.id, verdict: "adopt" }));
    expect(adopted).toContain("已记为采用。");
    expect(adopted).toContain(`这次委派返工了 1 轮、列了 1 个问题。如果是 Codex 反复会出的问题、下次派工值得多交代一句，用 suduo_agent_profile_update 记进它的画像（evidence 填 ${reworked.id}）；一次性的不用记。`);

    // 丢弃、接手：提。只有「派工单没写清」的问题算主理方的，不算进「列了几个问题」。
    const discarded = await delegated(context);
    const discardReply = context.textOf(await context.tools.verdict(lead, { delegationId: discarded.id, verdict: "discard", issues: [{ category: "defect", problem: "导出的金额错了" }] }));
    expect(discardReply).toContain("这次委派列了 1 个问题、被丢弃。");
    const takenOver = await delegated(context);
    const takeoverReply = context.textOf(await context.tools.verdict(lead, { delegationId: takenOver.id, verdict: "takeover", issues: [{ category: "brief_unclear", problem: "我没写清账期格式" }] }));
    expect(takeoverReply).toContain("这次委派由你接手。");
    expect(takeoverReply).not.toContain("列了");

    // 「试一次」：顺利采用也提，说的是记下试的结果。
    const trial = await context.service.start({ parentSessionId: context.parent.id, agentId: "codex", task: "做个设置页", origin: "agent", brief: { taskType: "ui", trial: true } });
    context.rounds.set(trial.childSessionId!, [round({ answer: "做完了" })]);
    context.finish(trial.childSessionId!);
    const trialReply = context.textOf(await context.tools.verdict(lead, { delegationId: trial.id, verdict: "adopt" }));
    expect(trialReply).toContain(`这次是「试一次」：用 suduo_agent_profile_update 把结果记进 Codex 的画像（evidence 填 ${trial.id}）`);
  });
});

describe("主理与执行支持 Antigravity CLI（Claude + agy 协作）", () => {
  it("主理会话列 Agent 时区分本会话选定的执行 Agent 与其他 Agent、展示可选模型；派给未选 Agent 直接拒绝且不建委派记录", async () => {
    const context = setup();
    context.sessions.setWorkMode(context.parent.id, "lead", ["agy"]);
    const profiles = new AgentProfileService({
      repository: context.profileRepository,
      agents: () => [
        { id: "agy", displayName: "Antigravity CLI", version: "1.2.0" },
        { id: "codex", displayName: "Codex", version: "0.159.2" },
      ],
      resolveModel: (agentId) => ({
        model: agentId === "agy" ? "gemini-2.5-pro" : "model-b",
        effort: agentId === "agy" ? "high" : "high",
      }),
      projectName: () => "订单中心",
    });
    const tools = new DelegationTools({
      service: context.service,
      agents: () => [
        { id: "agy", displayName: "Antigravity CLI", runtimeAvailable: true, enabled: true, status: "ready", readOnlyCapable: true } as never,
        { id: "codex", displayName: "Codex", runtimeAvailable: true, enabled: true, status: "ready", readOnlyCapable: true } as never,
      ],
      usage: () => ({ running: 0, queued: 0 }),
      profiles,
      projectOf: () => context.project.id,
      sessionWorkMode: (sessionId) => {
        const s = context.sessions.getById(sessionId);
        return s === null ? null : { workMode: s.workMode ?? "solo", workerAgentIds: s.workerAgentIds ?? [] };
      },
      modelsOf: (agentId) => (agentId === "agy" ? ["gemini-2.5-pro", "claude-sonnet-4-5"] : []),
    });
    const lead = context.ctx(context.parent.id);
    const listed = context.textOf(tools.agentList(lead));
    expect(listed).toContain("本会话选定的执行 Agent（派工和请评审都只从这里选）：");
    expect(listed).toContain("- agy（Antigravity CLI）· 就绪");
    expect(listed).toContain("可选模型：gemini-2.5-pro、claude-sonnet-4-5");
    expect(listed).toContain("本机其他可用 Agent（未纳入本会话分工：不能派工，也不能请评审；用户想用时，请用户在分工里勾上）：");
    expect(listed).toContain("- codex（Codex）· 就绪");
    expect(listed).not.toContain("可做只读评审");

    const toSelectedResult = await tools.start(lead, {
      agentId: "agy",
      task: "快速修文案",
      model: "gemini-2.5-pro",
      reasoningEffort: "off",
    });
    expect(toSelectedResult.success).toBe(true);
    expect(context.childModels.at(-1)).toEqual({ model: "gemini-2.5-pro", reasoningEffort: "off" });
    expect(context.service.listForLead(context.parent.id)).toHaveLength(1);

    const toOtherResult = await tools.start(lead, { agentId: "codex", task: "用户口头让 Codex 顺便查一下" });
    expect(toOtherResult.success).toBe(false);
    const toOtherText = context.textOf(toOtherResult);
    expect(toOtherText).toContain("Codex 不在本会话勾选的执行 Agent 里");
    expect(toOtherText).toContain("Antigravity CLI");
    expect(toOtherText).toContain("分工");
    // 没创建任何新的委派记录。
    expect(context.service.listForLead(context.parent.id)).toHaveLength(1);

    // 英文会话同样拒绝并说明可用的执行 Agent 与 Roles 设置。
    const toOtherEn = await tools.start(context.ctx(context.parent.id, { locale: "en" }), { agentId: "codex", task: "Check something" });
    expect(toOtherEn.success).toBe(false);
    const toOtherEnText = context.textOf(toOtherEn);
    expect(toOtherEnText).toContain("Codex is not among the worker agents selected for this session");
    expect(toOtherEnText).toContain("Antigravity CLI");
    expect(toOtherEnText).toContain("Roles");
    expect(context.service.listForLead(context.parent.id)).toHaveLength(1);
  });

  it("solo 会话、未勾选执行 Agent 的 lead 会话及取不到分工时：派工一律拒绝且不建记录，agent_list 开头说明不能派工或请评审", async () => {
    const context = setup();
    let mode: { workMode: "solo" | "lead"; workerAgentIds: string[] } | null = { workMode: "solo", workerAgentIds: [] };
    const tools = new DelegationTools({
      service: context.service,
      agents: () => [
        { id: "agy", displayName: "Antigravity CLI", runtimeAvailable: true, enabled: true, status: "ready" } as never,
        { id: "codex", displayName: "Codex", runtimeAvailable: true, enabled: true, status: "ready" } as never,
      ],
      usage: () => ({ running: 0, queued: 0 }),
      sessionWorkMode: () => mode,
    });
    const ctx = context.ctx(context.parent.id);
    const ctxEn = context.ctx(context.parent.id, { locale: "en" });

    // agent_list 在 solo 下开头先说明不能派工或请评审，再照常列出 Agent 供参考（中英）。
    const soloListZh = context.textOf(tools.agentList(ctx));
    expect(soloListZh.startsWith("这个会话是「单独做」，没有勾选执行 Agent，不能派工或请别的 Agent 评审")).toBe(true);
    expect(soloListZh).toContain("本机可用的 Agent（仅供参考）：");
    expect(soloListZh).toContain("- codex（Codex）· 就绪");
    const soloListEn = context.textOf(tools.agentList(ctxEn));
    expect(soloListEn.startsWith("This session is set to “working alone” with no worker agents selected, so you cannot delegate or ask other agents for reviews")).toBe(true);
    expect(soloListEn).toContain("Available agents on this computer (for reference only):");
    expect(soloListEn).toContain("- codex (Codex) · ready");

    // 1. solo 会话派工 → 拒绝且不建记录（中英）。
    const soloResult = await tools.start(ctx, { agentId: "codex", task: "solo 模式下派给 codex" });
    expect(soloResult.success).toBe(false);
    expect(context.textOf(soloResult)).toContain("这个会话是「单独做」，没有勾选执行 Agent，不能派工，也不能请别的 Agent 评审");
    expect(context.textOf(soloResult)).toContain("用户想让 Codex 参与，请用户把会话的分工改成「主理 + 执行」并勾上它");
    expect(context.service.listForLead(context.parent.id)).toHaveLength(0);

    const soloResultEn = await tools.start(ctxEn, { agentId: "codex", task: "delegate in solo mode" });
    expect(soloResultEn.success).toBe(false);
    expect(context.textOf(soloResultEn)).toContain("working alone");
    expect(context.textOf(soloResultEn)).toContain("Codex");
    expect(context.textOf(soloResultEn)).toContain("lead + workers");
    expect(context.service.listForLead(context.parent.id)).toHaveLength(0);

    // 2. lead 但 workerAgentIds 为空 → 拒绝且不建记录。
    mode = { workMode: "lead", workerAgentIds: [] };
    const emptyLeadResult = await tools.start(ctx, { agentId: "codex", task: "lead 但未勾选执行 Agent 时派给 codex" });
    expect(emptyLeadResult.success).toBe(false);
    expect(context.textOf(emptyLeadResult)).toContain("没有勾选执行 Agent，不能派工");
    expect(context.service.listForLead(context.parent.id)).toHaveLength(0);

    // 3. sessionWorkMode 返回 null（取不到分工）→ 按一个都没勾处理，拒绝且不建记录。
    mode = null;
    const nullModeResult = await tools.start(ctx, { agentId: "codex", task: "取不到分工时派给 codex" });
    expect(nullModeResult.success).toBe(false);
    expect(context.textOf(nullModeResult)).toContain("没有勾选执行 Agent，不能派工");
    expect(context.service.listForLead(context.parent.id)).toHaveLength(0);

    // 4. 子会话、评审会话、试做会话仍按原有拦截返回 notMain。
    for (const flag of [{ delegateChild: true }, { reviewer: true }, { trial: true }]) {
      const blocked = await tools.start(context.ctx(context.parent.id, flag), { agentId: "codex", task: "x" });
      expect(blocked.success).toBe(false);
      expect(context.textOf(blocked)).toContain("子会话不能再委派");
    }
    expect(context.service.listForLead(context.parent.id)).toHaveLength(0);
  });

  it("本机派工忽略模型传入的降权 approvalMode（直接继承主会话档位），排查与只读复核任务在派工消息中注入只读提示词约束", async () => {
    const context = setup({ lead: true });
    context.sessions.update(context.parent.id, null, { approvalMode: "full" });
    const childModes: string[] = [];
    const origCreate = context.service["deps"].createChild.bind(context.service["deps"]);
    context.service["deps"].createChild = async (input) => {
      childModes.push(input.approvalMode);
      return origCreate(input);
    };
    await context.tools.start(context.ctx(context.parent.id), {
      agentId: "codex",
      task: "用 Figma 逐帧对稿，对照前端实现列差异",
      taskType: "review",
      approvalMode: "readonly",
    });
    expect(childModes).toEqual(["full"]);
    const firstMsg = context.sent.at(-1)?.text ?? "";
    expect(firstMsg).toContain("任务类型：只读复核");
    expect(firstMsg).toContain("只读约束：本次任务仅做只读排查、对稿或复核");

    // 父会话本身为手动 readonly 且派给不支持硬只读的 qwen-code 时：回退为常规最低档 ask，不抛 400
    context.sessions.update(context.parent.id, null, { approvalMode: "readonly" });
    await context.service.start({
      parentSessionId: context.parent.id,
      agentId: "qwen-code",
      task: "读一下前端结构",
      origin: "agent",
      brief: { taskType: "investigate" },
    });
    expect(childModes).toEqual(["full", "ask"]);
  });

  it("子会话有后台子 Agent 与响应式唤醒回合时不提前结算；等唤醒回合交回并结束才量核实结果，取消时一并停后台任务", async () => {
    const database = openBetterSqlite3Database(":memory:");
    runMigrations(database);
    closers.push(() => database.close());
    const projects = new ProjectRepository(database);
    const sessions = new SessionRepository(database);
    const delegations = new DelegationRepository(database);
    const project = projects.create({ name: "订单中心", rootPath: ROOT, rootPathKey: ROOT });
    const parent = sessions.create({ projectId: project.id, title: "导出对账单", state: "active", agentId: "claude-code", approvalMode: "auto" });
    sessions.setWorkMode(parent.id, "lead", ["agy"]);
    const broker = new EventBroker();
    const rounds = new Map<string, ProjectedRound[]>();
    const interrupted: Array<{ sessionId: string; turnId: string }> = [];
    const service = new DelegationService({
      delegations,
      sessions,
      threads: { getPrimary: (sessionId) => ({ id: "binding-" + sessionId, threadRef: { runtimeId: "acp-agy", runtimeKind: "acp", threadId: "t-" + sessionId } }) as never },
      approvals: { countPendingBySession: () => 0 },
      ledger: { append: () => ({ seq: 1 }) as never } as never,
      broker,
      messages: { send: async () => ({ turnRef: { turnId: "turn-init" } }) },
      clientTurnId: stableClientTurnId,
      mergesIntoRunningTurn: () => false,
      interrupt: async (sessionId, turnId) => {
        interrupted.push({ sessionId, turnId });
      },
      scheduler: { sessionRunning: () => false, cancel: () => true, queuePosition: () => null },
      rounds: (sessionId) => rounds.get(sessionId) ?? [],
      createChild: async ({ parent: source, agentId, task }) => {
        const child = sessions.create({
          projectId: source.projectId,
          title: task,
          state: "active",
          agentId,
          graph: { parentSessionId: source.id, rootSessionId: source.id, relation: "delegate" },
        });
        return { id: child.id } as SessionDto;
      },
      agentProblem: () => null,
      agentName: (agentId) => (agentId === "agy" ? "Antigravity CLI" : agentId),
      workspaceRoot: () => ROOT,
      now: () => 5_000,
    });
    const emitChild = (childId: string, type: string, payload: JsonValue, turnId: string | null = null) =>
      broker.publish({
        seq: 1,
        eventId: "ev",
        sessionId: childId,
        source: "test",
        type,
        payload,
        threadRef: { runtimeId: "acp-agy", runtimeKind: "acp", threadId: "t-" + childId },
        turnRef: turnId === null ? null : { threadId: "t-" + childId, turnId },
        ts: 5_000,
      } as unknown as EventEnvelope<string, JsonValue>);

    const d1 = await service.start({ parentSessionId: parent.id, agentId: "agy", task: "实现导出接口", origin: "agent", brief: BRIEF, autoHandback: false });
    const child1 = d1.childSessionId!;
    // 1. 首轮里起了后台子 Agent，首轮结束后委派仍应保持 running
    emitChild(child1, "background.tasks-updated", { tasks: [{ taskId: "sub-1", kind: "agent", title: "Subworker" }] });
    rounds.set(child1, [round({ answer: "已启动后台子 Agent 处理中…" })]);
    emitChild(child1, "turn.completed", { turn: { id: "turn-init", status: "completed" } }, "turn-init");
    expect(service.get(d1.id).status).toBe("running");

    // 2. 子 Agent 刚结束、等待响应式唤醒（awaitingFollowup: true）：仍保持 running
    emitChild(child1, "background.tasks-updated", { tasks: [], awaitingFollowup: true });
    expect(service.get(d1.id).status).toBe("running");

    // 3. 响应式唤醒回合（trigger: "agent"）开始并清掉 awaitingFollowup：继续等该唤醒回合结束
    emitChild(child1, "turn.started", { turn: { id: "turn-wakeup", status: "inProgress", trigger: "agent" } }, "turn-wakeup");
    emitChild(child1, "background.tasks-updated", { tasks: [] });
    expect(service.get(d1.id).status).toBe("running");

    // 4. 唤醒回合里跑过验证命令、改了文件、调了交回单并收口：此时委派才完成，核实结果完整包含唤醒回合产物
    rounds.set(child1, [
      round({ answer: "已启动后台子 Agent 处理中…" }),
      round({
        index: 2,
        seq: 2,
        answer: "子 Agent 已完成并核实通过",
        commands: [{ command: "pnpm test export", exitCode: 0, output: "PASS" }],
        files: [{ path: `${ROOT}/server/src/export/statement.ts`, kind: "add", diff: "export const ok = true;\n" }],
      }),
    ]);
    service.submit(child1, {
      summary: "完成了对账单导出",
      criteria: [
        { index: 1, status: "done", evidence: "statement.ts" },
        { index: 2, status: "done", evidence: "empty csv" },
      ],
      notDone: [],
      deviations: [],
      assumptions: [],
      commands: [{ command: "pnpm test export", passed: true }],
    });
    emitChild(child1, "turn.completed", { turn: { id: "turn-wakeup", status: "completed" } }, "turn-wakeup");

    const finished = service.get(d1.id);
    expect(finished.status).toBe("completed");
    expect(finished.result?.finalMessage).toBe("子 Agent 已完成并核实通过");
    expect(finished.submission?.summary).toBe("完成了对账单导出");
    expect(finished.facts?.commands).toEqual([{ command: "pnpm test export", result: "passed", exitCode: 0 }]);
    expect(finished.facts?.outOfScope).toBe(0);

    // 5. 前台回合已结束但后台子 Agent 仍在跑时取消委派（含返工轮）：发出 turnId: "" 停后台任务并清掉返工结论
    const d2 = await service.start({ parentSessionId: parent.id, agentId: "agy", task: "另一项后台任务", origin: "agent", autoHandback: false });
    const child2 = d2.childSessionId!;
    rounds.set(child2, [round({ answer: "第一轮先交了" })]);
    emitChild(child2, "turn.completed", { turn: { id: "turn-init", status: "completed" } }, "turn-init");
    await service.verdict(d2.id, { verdict: "rework", by: "agent", issues: [{ category: "defect", problem: "漏了空行处理" }] });
    emitChild(child2, "background.tasks-updated", { tasks: [{ taskId: "sub-2", kind: "agent", title: "Long runner" }] });
    emitChild(child2, "turn.completed", { turn: { id: "turn-init", status: "completed" } }, "turn-init");
    expect(service.get(d2.id).status).toBe("running");
    const cancelled = await service.cancel(d2.id);
    expect(cancelled.status).toBe("cancelled");
    expect(service.get(d2.id).verdict).toBeNull();
    expect(interrupted).toContainEqual({ sessionId: child2, turnId: "" });

    // 6. 后台子 Agent 运行期间子进程崩溃（agent-background-tasks-ended）：记为 failed，不被首轮 completed 掩盖
    const d3 = await service.start({ parentSessionId: parent.id, agentId: "agy", task: "后台崩溃任务", origin: "agent", autoHandback: false });
    const child3 = d3.childSessionId!;
    emitChild(child3, "background.tasks-updated", { tasks: [{ taskId: "sub-3", kind: "agent", title: "Crasher" }] });
    emitChild(child3, "turn.completed", { turn: { id: "turn-init", status: "completed" } }, "turn-init");
    expect(service.get(d3.id).status).toBe("running");
    emitChild(child3, "runtime.warning", { code: "agent-background-tasks-ended", message: "Antigravity CLI exited" });
    emitChild(child3, "background.tasks-updated", { tasks: [] });
    expect(service.get(d3.id)).toMatchObject({ status: "failed", error: "Antigravity CLI exited" });
  });
});
