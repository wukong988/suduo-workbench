import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, AgentSettingsDto, CodexModelOptionDto, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { AgentCatalogService } from "../src/application/agents/agent-catalog-service.js";
import { AgentModelCache, agentModelsPathFor } from "../src/application/agents/agent-model-cache.js";
import { acpModelOptions, agentModelList, claudeModelOptions, isModelName, withClaudeDefault } from "../src/application/agents/agent-models.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { AGENT_CATALOG } from "../src/application/agents/catalog.js";
import { modelConfigOf } from "../src/infrastructure/runtime/acp/acp-runtime.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** Agent 接入整合 A4：模型列表来自各家 Agent 本身（需求 D5、4.6；技术设计 D-T5、D-T6）。 */

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-agent-models-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve() {
    return { acknowledged: true };
  }
  async interrupt() {}
  async *subscribe() {}
}

const option = (id: string, extra: Partial<CodexModelOptionDto> = {}): CodexModelOptionDto => ({
  id,
  model: id,
  displayName: id.toUpperCase(),
  isDefault: false,
  supportedReasoningEfforts: ["low", "high"],
  defaultReasoningEffort: null,
  ...extra,
});

describe("模型列表缓存（内存 + 本机 JSON）", () => {
  it("记下后重启（新实例读文件）还在，来源从「刚报的」变成「上一次的」；空列表也记（这家不提供模型选择）", () => {
    const file = agentModelsPathFor(join(tempDir(), "settings.json"));
    expect(file.endsWith("agent-models.json")).toBe(true);
    const cache = new AgentModelCache(file, { now: () => 42 });
    expect(cache.get("claude-code")).toBeNull();
    cache.set("claude-code", [option("opus", { isDefault: true }), option("sonnet")]);
    cache.set("opencode", []);
    expect(cache.get("claude-code")).toMatchObject({ updatedAt: 42, fresh: true, items: [{ id: "opus", isDefault: true }, { id: "sonnet" }] });

    const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(written).toMatchObject({ schemaVersion: 1, agents: { "claude-code": { updatedAt: 42 }, opencode: { items: [] } } });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const reloaded = new AgentModelCache(file);
    expect(reloaded.get("claude-code")).toEqual({ updatedAt: 42, fresh: false, items: [option("opus", { isDefault: true }), option("sonnet")] });
    expect(reloaded.get("opencode")).toEqual({ updatedAt: 42, fresh: false, items: [] });
  });

  it("列表没变只刷新内存里的时间、不重写文件；读坏文件当没有，形状不对的项丢掉", () => {
    const file = join(tempDir(), "agent-models.json");
    let now = 1;
    const cache = new AgentModelCache(file, { now: () => now });
    cache.set("claude-code", [option("opus")]);
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, agents: { "claude-code": { updatedAt: 1, items: [option("opus")] }, marker: { updatedAt: 9, items: [] } } }));
    now = 2;
    cache.set("claude-code", [option("opus")]);
    // 没重写：手动加进去的 marker 还在
    expect(readFileSync(file, "utf8")).toContain("marker");
    expect(cache.get("claude-code")?.updatedAt).toBe(2);

    writeFileSync(file, "{ not json");
    expect(new AgentModelCache(file).get("claude-code")).toBeNull();
    writeFileSync(file, JSON.stringify({ agents: { x: { items: [{ id: "" }, { id: "a", model: "a" }, "junk"] }, y: "bad" } }));
    const tolerant = new AgentModelCache(file);
    expect(tolerant.get("x")?.items).toEqual([{ id: "a", model: "a", displayName: "a", isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: null }]);
    expect(tolerant.get("y")).toBeNull();
  });
});

describe("Claude supportedModels → 模型选项", () => {
  it("default 一行不单列、它解析到的模型标成默认；推理强度只留 Claude 的五档；不支持推理强度的给空；名字不合规的丢掉", () => {
    const items = claudeModelOptions([
      { value: "default", resolvedModel: "claude-opus-9", displayName: "Default (recommended)", description: "Opus 9", supportedEffortLevels: ["low", "high"] },
      { value: "opus", resolvedModel: "claude-opus-9", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
      { value: "sonnet[1m]", resolvedModel: "claude-sonnet-9", displayName: "Sonnet (1M context)", description: "", supportedEffortLevels: ["low", "weird" as never, "high", "high"] },
      { value: "haiku", resolvedModel: "claude-haiku-9", displayName: "Haiku", description: "", supportsEffort: false, supportedEffortLevels: ["low"] },
      { value: "bad model!", displayName: "Bad", description: "" },
      { value: "claude-x", displayName: " ", description: "" },
    ]);
    expect(items).toEqual([
      { id: "opus", model: "opus", displayName: "Opus", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: null },
      { id: "sonnet[1m]", model: "sonnet[1m]", displayName: "Sonnet (1M context)", isDefault: false, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: null },
      { id: "haiku", model: "haiku", displayName: "Haiku", isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: null },
      { id: "claude-x", model: "claude-x", displayName: "claude-x", isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: null },
    ]);
    // 没有 default 一行、或它不带解析结果：不标默认
    expect(claudeModelOptions([{ value: "opus", displayName: "Opus", description: "" }])[0]!.isDefault).toBe(false);
  });

  it("模型名规则收方括号与 @，不收空格、超长", () => {
    expect(isModelName("sonnet[1m]")).toBe(true);
    expect(isModelName("claude-sonnet-4@20250514")).toBe(true);
    expect(isModelName("openrouter/x-ai/grok:free")).toBe(true);
    expect(isModelName("a b")).toBe(false);
    expect(isModelName("")).toBe(false);
    expect(isModelName("x".repeat(129))).toBe(false);
  });
});

describe("ACP 会话配置项 → 模型选项", () => {
  it("解析 model / thought_level 两类下拉（展开分组），其余类别与开关不管；当前值即默认；取值不合规的丢掉", () => {
    const config = modelConfigOf([
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: [{ value: "plan", name: "Plan" }] },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "anthropic/sonnet",
        options: [
          { group: "anthropic", name: "Anthropic", options: [{ value: "anthropic/sonnet", name: "Sonnet" }] },
          { group: "x", name: "X", options: [{ value: "x/bad value", name: "Bad" }, { value: "x/grok", name: "" }] },
        ],
      },
      { id: "think", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "Max!", name: "Max" }] },
      { id: "fast", name: "Fast", category: "_custom", type: "boolean", currentValue: true },
    ]);
    expect(config).toEqual({
      model: { configId: "model", current: "anthropic/sonnet", values: [{ value: "anthropic/sonnet", name: "Sonnet" }, { value: "x/bad value", name: "Bad" }, { value: "x/grok", name: "" }] },
      effort: { configId: "think", current: "high", values: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "Max!", name: "Max" }] },
    });
    expect(acpModelOptions(config)).toEqual([
      { id: "anthropic/sonnet", model: "anthropic/sonnet", displayName: "Sonnet", isDefault: true, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
      { id: "x/grok", model: "x/grok", displayName: "x/grok", isDefault: false, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    ]);
    expect(modelConfigOf(undefined)).toEqual({ model: null, effort: null });
    expect(acpModelOptions({ model: null, effort: null })).toEqual([]);
  });
});

describe("模型列表的来源", () => {
  it("Codex 来自 model/list；Claude 与 ACP 用上一次报的（这次运行里报的算 agent），没有时 Claude 兜底、ACP 为 none", async () => {
    const file = join(tempDir(), "agent-models.json");
    const codexModels = async () => [option("gpt-x", { isDefault: true })];
    const cache = new AgentModelCache(file, { now: () => 7 });
    expect(await agentModelList("codex", { codexModels, cache })).toEqual({ items: [option("gpt-x", { isDefault: true })], source: "agent", updatedAt: null });
    expect(await agentModelList("claude-code", { codexModels, cache })).toMatchObject({ source: "fallback", updatedAt: null, items: [{ id: "opus" }, { id: "sonnet" }, { id: "haiku" }] });
    expect(await agentModelList("opencode", { codexModels, cache })).toEqual({ items: [], source: "none", updatedAt: null });

    cache.set("claude-code", [option("opus[1m]")]);
    cache.set("opencode", []);
    expect(await agentModelList("claude-code", { codexModels, cache })).toEqual({ items: [option("opus[1m]")], source: "agent", updatedAt: 7 });
    const restarted = new AgentModelCache(file);
    expect(await agentModelList("claude-code", { codexModels, cache: restarted })).toMatchObject({ source: "cached", updatedAt: 7 });
    expect(await agentModelList("opencode", { codexModels, cache: restarted })).toEqual({ items: [], source: "cached", updatedAt: 7 });
  });

  it("接口带上来源：Claude 报过之后从兜底变成 agent", async () => {
    const dir = tempDir();
    const agentModels = new AgentModelCache(join(dir, "agent-models.json"), { now: () => 99 });
    const agents = new AgentCatalogService({ store: new AgentSettingsStore(join(dir, "agent-settings.json")), codexBin: "/bundled/codex", catalog: AGENT_CATALOG });
    const context = createMinimalHttpContext(new IdleRuntime(), { agents, agentModels });
    try {
      const get = async () => (await context.server.inject({ method: "GET", url: "/api/v1/agents/claude-code/models", headers: { host: HOST } })).json() as Record<string, unknown>;
      expect(await get()).toMatchObject({ source: "fallback", updatedAt: null });
      agentModels.set("claude-code", claudeModelOptions([{ value: "opus", displayName: "Opus", description: "", supportedEffortLevels: ["high"] }]));
      expect(await get()).toEqual({
        models: ["opus"],
        items: [{ id: "opus", model: "opus", displayName: "Opus", isDefault: false, supportedReasoningEfforts: ["high"], defaultReasoningEffort: null }],
        source: "agent",
        updatedAt: 99,
      });
    } finally {
      await context.close();
    }
  });
});

describe("Claude 的「默认」按它自己设置里实际会用的标（跟随默认时 SuDuo 不传模型）", () => {
  const listed = [
    option("opus", { displayName: "Opus 5.5", isDefault: true, supportedReasoningEfforts: ["low", "high", "max"] }),
    option("sonnet", { displayName: "Sonnet 5.5" }),
    option("claude-fable-5-1", { displayName: "Fable 5.1" }),
  ];

  it("没设（null / default / 不合规的名字）：照 Claude 报的账号推荐默认", () => {
    for (const configured of [null, "default", "bad model"]) expect(withClaudeDefault(listed, configured)).toEqual(listed);
  });

  it("设了列表里有的：只标那一项", () => {
    const items = withClaudeDefault(listed, "claude-fable-5-1");
    expect(items.map((item) => [item.id, item.isDefault])).toEqual([["opus", false], ["sonnet", false], ["claude-fable-5-1", true]]);
    expect(listed[0]!.isDefault).toBe(true);
  });

  it("设了列表里没有的：补一项放最前；带方括号的借同名项的显示名与推理强度，借不到用原名、不给推理强度", () => {
    expect(withClaudeDefault(listed, "opus[1m]")).toEqual([
      option("opus[1m]", { displayName: "Opus 5.5 (1M)", isDefault: true, supportedReasoningEfforts: ["low", "high", "max"] }),
      { ...listed[0]!, isDefault: false },
      listed[1],
      listed[2],
    ]);
    expect(withClaudeDefault(listed, "claude-opus-5-5")[0]).toEqual(option("claude-opus-5-5", { displayName: "claude-opus-5-5", isDefault: true, supportedReasoningEfforts: [] }));
  });

  it("列表接口：Claude 现读它的设置（缓存与兜底都改标），别家不受影响", async () => {
    const cache = new AgentModelCache(join(tempDir(), "agent-models.json"), { now: () => 7 });
    const codexModels = async () => [option("gpt-x", { isDefault: true })];
    let configured: string | null = "sonnet";
    const claudeDefaultModel = async () => configured;
    const defaultOf = async (agentId: string) => (await agentModelList(agentId, { codexModels, cache, claudeDefaultModel })).items.filter((item) => item.isDefault).map((item) => item.id);
    expect(await defaultOf("claude-code")).toEqual(["sonnet"]);
    cache.set("claude-code", listed);
    expect(await defaultOf("claude-code")).toEqual(["sonnet"]);
    configured = "claude-fable-5-1";
    expect(await defaultOf("claude-code")).toEqual(["claude-fable-5-1"]);
    configured = null;
    expect(await defaultOf("claude-code")).toEqual(["opus"]);
    expect(await defaultOf("codex")).toEqual(["gpt-x"]);
  });

  it("接口接上了：GET /agents/claude-code/models 按 Claude Code 的设置标默认", async () => {
    const dir = tempDir();
    const agentModels = new AgentModelCache(join(dir, "agent-models.json"));
    agentModels.set("claude-code", listed);
    const agents = new AgentCatalogService({ store: new AgentSettingsStore(join(dir, "agent-settings.json")), codexBin: "/bundled/codex", catalog: AGENT_CATALOG });
    const context = createMinimalHttpContext(new IdleRuntime(), { agents, agentModels, claudeDefaultModel: async () => "claude-fable-5-1" });
    try {
      const body = (await context.server.inject({ method: "GET", url: "/api/v1/agents/claude-code/models", headers: { host: HOST } })).json() as { items: CodexModelOptionDto[] };
      expect(body.items.filter((item) => item.isDefault).map((item) => item.id)).toEqual(["claude-fable-5-1"]);
    } finally {
      await context.close();
    }
  });
});

const HOST = "127.0.0.1:8790";
const writeHeaders = () => ({ host: HOST, origin: `http://${HOST}`, "idempotency-key": randomUUID(), "content-type": "application/json" });

describe("旧版本存的同时运行上限（2026-10-23 起不限）", () => {
  it("读进来照常用、设置里不再给出；改别的设置时原样留在文件里（回到旧版本照旧可用）", () => {
    const dir = tempDir();
    const file = join(dir, "agent-settings.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, defaultAgentId: "codex", agents: { "claude-code": { concurrency: 3 } }, globalConcurrency: 6 }));
    const agents = new AgentCatalogService({ store: new AgentSettingsStore(file), codexBin: "/bundled/codex", catalog: AGENT_CATALOG });
    const settings = agents.settings();
    expect(settings).not.toHaveProperty("globalConcurrency");
    expect(settings.agents.find((agent) => agent.id === "claude-code")).not.toHaveProperty("concurrency");
    agents.updateSettings({ agents: [{ id: "claude-code", enabled: false }] });
    const stored = JSON.parse(readFileSync(file, "utf8")) as { agents: Record<string, unknown>; globalConcurrency?: number };
    expect(stored.agents["claude-code"]).toEqual({ concurrency: 3, enabled: false });
    expect(stored.globalConcurrency).toBe(6);
  });
});

describe("每家 Agent 的默认模型与推理强度（agent-settings.json 的 defaults）", () => {
  it("经 PUT /api/v1/settings/agents 读写：只改带了的字段、null 清掉；存进文件，重启后还在；不合规的 400", async () => {
    const dir = tempDir();
    const file = join(dir, "agent-settings.json");
    const agents = new AgentCatalogService({ store: new AgentSettingsStore(file), codexBin: "/bundled/codex", catalog: AGENT_CATALOG });
    const context = createMinimalHttpContext(new IdleRuntime(), { agents });
    try {
      const put = (payload: unknown) => context.server.inject({ method: "PUT", url: "/api/v1/settings/agents", headers: writeHeaders(), payload: payload as Record<string, unknown> });
      const defaultsOf = (settings: AgentSettingsDto, id: string) => settings.agents.find((agent) => agent.id === id)?.defaults;

      const initial = (await context.server.inject({ method: "GET", url: "/api/v1/settings/agents", headers: { host: HOST } })).json() as AgentSettingsDto;
      expect(defaultsOf(initial, "claude-code")).toEqual({ model: null, effort: null });

      const first = await put({ agents: [{ id: "claude-code", defaults: { model: "sonnet[1m]", effort: "high" } }] });
      expect(first.statusCode, first.body).toBe(200);
      expect(defaultsOf(first.json() as AgentSettingsDto, "claude-code")).toEqual({ model: "sonnet[1m]", effort: "high" });

      const second = await put({ agents: [{ id: "claude-code", defaults: { effort: null } }, { id: "opencode", defaults: { model: "anthropic/claude-sonnet" } }] });
      expect(defaultsOf(second.json() as AgentSettingsDto, "claude-code")).toEqual({ model: "sonnet[1m]", effort: null });
      expect(defaultsOf(second.json() as AgentSettingsDto, "opencode")).toEqual({ model: "anthropic/claude-sonnet", effort: null });

      // 已有字段（启用等）不受影响；文件里只存设了的
      const stored = JSON.parse(readFileSync(file, "utf8")) as { agents: Record<string, unknown> };
      expect(stored.agents["claude-code"]).toEqual({ defaults: { model: "sonnet[1m]" } });
      expect(new AgentSettingsStore(file).defaults("opencode")).toEqual({ model: "anthropic/claude-sonnet", effort: null });

      expect((await put({ agents: [{ id: "claude-code", defaults: { model: "bad model!" } }] })).statusCode).toBe(400);
      expect((await put({ agents: [{ id: "claude-code", defaults: { effort: "HIGH" } }] })).statusCode).toBe(400);
      expect((await put({ agents: [{ id: "claude-code", defaults: "opus" }] })).statusCode).toBe(400);
      expect(new AgentSettingsStore(file).defaults("claude-code")).toEqual({ model: "sonnet[1m]", effort: null });
    } finally {
      await context.close();
    }
  });
});
