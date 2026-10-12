import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeRegistry, SessionDto } from "@suduo/client-contracts";
import { AgentModelCache } from "../src/application/agents/agent-model-cache.js";
import { resolveTurnModel, turnModelResolver } from "../src/application/agents/agent-models.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { DelegationService } from "../src/application/collab/delegation-service.js";
import { ReviewService } from "../src/application/collab/review-service.js";
import type { EventLedger } from "../src/application/event-ledger.js";
import { EventBroker } from "../src/application/event-broker.js";
import { MessageService, stableClientTurnId } from "../src/application/message-service.js";
import type { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { DelegationRepository } from "../src/infrastructure/db/repositories/delegation-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ReviewRepository } from "../src/infrastructure/db/repositories/review-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

/**
 * A4「跟随默认」的解析（用户 2026-10-12 拍板）：Claude Code 与 ACP 的会话跟随默认时，回合开始先用 SuDuo 里给这家设的
 * 默认模型 / 推理强度，没设才用 Agent 自己的；Codex 不变。只在发消息开回合这一处解析——委派、评审也走它。
 */

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

describe("resolveTurnModel", () => {
  const none = { model: null, effort: null };

  it("Codex 同样：跟随默认用 SuDuo 的默认，没设交给 Codex 自己（配置里的默认或接入里的模型名）；显式选的照旧", () => {
    expect(resolveTurnModel("codex", none, { model: "gpt-x", effort: "high" })).toEqual({ model: "gpt-x", effort: "high" });
    expect(resolveTurnModel("codex", none, none)).toEqual(none);
    expect(resolveTurnModel("codex", { model: "gpt-y", effort: null }, { model: "gpt-x", effort: "high" })).toEqual({ model: "gpt-y", effort: null });
  });

  it("跟随默认用 SuDuo 的默认，没设交给 Agent 自己的；会话显式选的照旧", () => {
    expect(resolveTurnModel("claude-code", none, { model: "sonnet", effort: "high" })).toEqual({ model: "sonnet", effort: "high" });
    expect(resolveTurnModel("claude-code", none, none)).toEqual(none);
    expect(resolveTurnModel("opencode", { model: "x/a", effort: "low" }, { model: "x/b", effort: "high" })).toEqual({ model: "x/a", effort: "low" });
    // 只设了推理强度：模型交给 Agent 自己的默认，强度照用
    expect(resolveTurnModel("claude-code", none, { model: null, effort: "medium" })).toEqual({ model: null, effort: "medium" });
  });

  it("会话显式换了模型、推理强度跟随默认：只在确知新模型支持默认那一档时套用", () => {
    const defaults = { model: "opus", effort: "max" };
    const efforts = (model: string) => ({ opus: ["low", "max"], sonnet: ["low", "max"], haiku: [] as string[] })[model] ?? null;
    expect(resolveTurnModel("claude-code", { model: "opus", effort: null }, defaults)).toEqual({ model: "opus", effort: "max" });
    expect(resolveTurnModel("claude-code", { model: "sonnet", effort: null }, defaults, efforts)).toEqual({ model: "sonnet", effort: "max" });
    expect(resolveTurnModel("claude-code", { model: "haiku", effort: null }, defaults, efforts)).toEqual({ model: "haiku", effort: null });
    expect(resolveTurnModel("claude-code", { model: "unknown-model", effort: null }, defaults, efforts)).toEqual({ model: "unknown-model", effort: null });
  });

  it("只设默认推理强度、模型跟随 Agent 自己的默认：确知那个模型不支持这一档就不套用，不知道照设的给", () => {
    const defaults = { model: null, effort: "xhigh" };
    const efforts = (model: string) => ({ "gpt-x": ["low", "medium"], "gpt-y": ["low", "xhigh"] })[model] ?? null;
    expect(resolveTurnModel("codex", none, defaults, efforts, () => "gpt-x")).toEqual({ model: null, effort: null });
    expect(resolveTurnModel("codex", none, defaults, efforts, () => "gpt-y")).toEqual({ model: null, effort: "xhigh" });
    expect(resolveTurnModel("codex", none, defaults, efforts, () => null)).toEqual({ model: null, effort: "xhigh" });
  });

  it("Codex 的模型清单记进缓存后，显式换模型时同样按清单判断默认推理强度", () => {
    const cache = new AgentModelCache(null);
    cache.set("codex", [
      { id: "gpt-x", model: "gpt-x", displayName: "X", isDefault: true, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: null },
      { id: "gpt-y", model: "gpt-y", displayName: "Y", isDefault: false, supportedReasoningEfforts: ["low"], defaultReasoningEffort: null },
    ]);
    const resolve = turnModelResolver({ defaults: () => ({ model: "gpt-z", effort: "high" }), cache });
    expect(resolve("codex", { model: "gpt-x", effort: null })).toEqual({ model: "gpt-x", effort: "high" });
    expect(resolve("codex", { model: "gpt-y", effort: null })).toEqual({ model: "gpt-y", effort: null });
  });

  it("接 Agent 设置与模型缓存：设置改了下一个回合就用新的", () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-turn-model-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new AgentSettingsStore(join(dir, "agent-settings.json"));
    const cache = new AgentModelCache(null);
    cache.set("claude-code", [{ id: "haiku", model: "haiku", displayName: "Haiku", isDefault: false, supportedReasoningEfforts: ["low"], defaultReasoningEffort: null }]);
    const resolve = turnModelResolver({ defaults: (agentId) => store.defaults(agentId), cache });
    expect(resolve("claude-code", none)).toEqual(none);
    store.update({ agents: [{ id: "claude-code", defaults: { model: "opus", effort: "low" } }] });
    expect(resolve("claude-code", none)).toEqual({ model: "opus", effort: "low" });
    expect(resolve("claude-code", { model: "haiku", effort: null })).toEqual({ model: "haiku", effort: "low" });
  });
});

/** 真的消息服务 + 记下回合参数的假运行时；委派、评审用真的服务，经同一个消息服务开回合。 */
function setup() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const dir = mkdtempSync(join(tmpdir(), "suduo-turn-model-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const project = projects.create({ name: "p", rootPath: "/tmp/suduo-turn-model", rootPathKey: "/tmp/suduo-turn-model" });
  const attach = (sessionId: string) =>
    threads.attach({ sessionId, threadRef: { runtimeId: "fake", runtimeKind: "fake", threadId: "thread-" + sessionId }, role: "primary", ordinal: 0, primary: true, metadata: {} });
  const newSession = (agentId: string, model?: string) => {
    const session = sessions.create({ projectId: project.id, title: "主会话", state: "active", agentId, ...(model === undefined ? {} : { model }) });
    attach(session.id);
    return session;
  };
  const turns: Array<{ sessionId: string; model: string | null | undefined; reasoningEffort: string | null | undefined }> = [];
  const runtimes = {
    get: () => ({
      startTurn: async (input: { sessionId: string; model?: string | null; reasoningEffort?: string | null }) => {
        turns.push({ sessionId: input.sessionId, model: input.model, reasoningEffort: input.reasoningEffort });
        return { turnRef: { threadId: "thread-" + input.sessionId, turnId: "turn-" + String(turns.length) }, acceptedAt: 1 };
      },
    }),
  } as unknown as RuntimeRegistry;
  const ledger = {
    append: () => ({ seq: 1 }),
  } as unknown as EventLedger;
  const messages = new MessageService(projects, sessions, threads, runtimes, { ensureReadyOrRebuild: async () => null } as unknown as RuntimeSupervisor, ledger, null);
  const store = new AgentSettingsStore(join(dir, "agent-settings.json"));
  store.update({
    agents: [
      { id: "claude-code", defaults: { model: "sonnet", effort: "high" } },
      { id: "opencode", defaults: { model: "anthropic/claude-sonnet" } },
      { id: "codex", defaults: { model: "gpt-x", effort: "low" } },
    ],
  });
  messages.setTurnModelResolver(turnModelResolver({ defaults: (agentId) => store.defaults(agentId) }));
  const broker = new EventBroker();
  const common = {
    sessions,
    threads,
    ledger,
    broker,
    messages,
    clientTurnId: stableClientTurnId,
    interrupt: async () => undefined,
    rounds: () => [],
    agentProblem: () => null,
    agentName: (agentId: string) => agentId,
    log: () => undefined,
  };
  const delegations = new DelegationService({
    ...common,
    delegations: new DelegationRepository(database),
    approvals: { countPendingBySession: () => 0 },
    mergesIntoRunningTurn: () => false,
    scheduler: { sessionRunning: () => false, cancel: () => true, queuePosition: () => null, lend: () => () => undefined },
    createChild: async ({ parent, agentId, task }) => {
      const child = sessions.create({ projectId: parent.projectId, title: task, state: "active", agentId, graph: { parentSessionId: parent.id, rootSessionId: parent.id, relation: "delegate" } });
      attach(child.id);
      return { id: child.id } as SessionDto;
    },
  });
  const reviews = new ReviewService({
    ...common,
    reviews: new ReviewRepository(database),
    scheduler: { cancel: () => true },
    createReviewer: async ({ target, agentId }) => {
      const reviewer = sessions.create({ projectId: target.projectId, title: "评审", state: "active", agentId, graph: { parentSessionId: target.id, rootSessionId: target.id, relation: "review" } });
      attach(reviewer.id);
      return { id: reviewer.id } as SessionDto;
    },
    requirementOf: () => null,
  });
  const send = (sessionId: string, text: string) => messages.send(sessionId, { content: [{ type: "text", text }] }, "k-" + text + sessionId, {});
  return { newSession, turns, delegations, reviews, send, store };
}

describe("发消息开回合时解析（所有路径同一处）", () => {
  it("开工的会话：跟随默认用 SuDuo 的默认，显式选的照旧；Codex 也套用", async () => {
    const context = setup();
    const follow = context.newSession("claude-code");
    const pinned = context.newSession("claude-code", "opus");
    const codex = context.newSession("codex");
    await context.send(follow.id, "a");
    await context.send(pinned.id, "b");
    await context.send(codex.id, "c");
    expect(context.turns).toEqual([
      { sessionId: follow.id, model: "sonnet", reasoningEffort: "high" },
      { sessionId: pinned.id, model: "opus", reasoningEffort: null },
      { sessionId: codex.id, model: "gpt-x", reasoningEffort: "low" },
    ]);
  });

  it("委派：子会话（不经开工对话框，跟随默认）的回合用 SuDuo 给这家设的默认", async () => {
    const context = setup();
    const parent = context.newSession("codex");
    const delegation = await context.delegations.start({ parentSessionId: parent.id, agentId: "opencode", task: "补测试", approvalMode: "auto", origin: "user" });
    expect(context.turns).toEqual([{ sessionId: delegation.childSessionId, model: "anthropic/claude-sonnet", reasoningEffort: null }]);
  });

  it("评审：评审会话的回合同样用 SuDuo 给这家设的默认；改了默认，下一个回合就用新的", async () => {
    const context = setup();
    const target = context.newSession("codex");
    const review = await context.reviews.start({ targetSessionId: target.id, agentId: "claude-code", origin: "user" });
    expect(context.turns).toEqual([{ sessionId: review.reviewerSessionId, model: "sonnet", reasoningEffort: "high" }]);
    context.store.update({ agents: [{ id: "claude-code", defaults: { model: null, effort: null } }] });
    await context.send(review.reviewerSessionId!, "再看一下");
    expect(context.turns.at(-1)).toEqual({ sessionId: review.reviewerSessionId, model: null, reasoningEffort: null });
  });
});
