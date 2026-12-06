import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  SaveWorkModePresetRequest,
  SetDefaultWorkModeRequest,
  StartThreadResult,
  StartTurnResult,
  WorkModePresetDto,
  WorkModePresetsDto,
} from "@suduo/client-contracts";
import { AgentCatalogService } from "../src/application/agents/agent-catalog-service.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 分工组合 S1（分工组合需求 R1、R4）：存储、校验、持久化与 HTTP 接口。 */

const dirs: string[] = [];
const contexts: Array<ReturnType<typeof createMinimalHttpContext>> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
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

function makeCatalog(filePath: string, now: () => number = () => 1_000): {
  store: AgentSettingsStore;
  agents: AgentCatalogService;
} {
  const store = new AgentSettingsStore(filePath);
  const agents = new AgentCatalogService({
    store,
    codexBin: "/bundled/codex",
    now,
    // 故意全部找不到可执行文件，验证保存组合不检查是否安装或就绪。
    resolve: () => null,
  });
  return { store, agents };
}

describe("AgentSettingsStore 分工组合存储与加载", () => {
  it("重新 new 一个 AgentSettingsStore 读同一个文件，组合和默认都还在", () => {
    const filePath = join(tempDir("suduo-presets-"), "agent-settings.json");
    let tick = 1_000;
    const { agents } = makeCatalog(filePath, () => (tick += 100));

    const first = agents.createWorkModePreset({
      name: "日常开发",
      leadAgentId: "claude-code",
      workerAgentIds: ["agy", "codex"],
    });
    const firstId = first.presets[0]!.id;
    const second = agents.createWorkModePreset({
      name: "轻量协作",
      leadAgentId: "codex",
      workerAgentIds: ["qwen-code"],
    });
    expect(second.presets).toHaveLength(2);
    agents.setDefaultWorkMode({ presetId: firstId });

    // 重新从磁盘加载，组合顺序与默认分工保持一致，且 schemaVersion 未升级。
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as { schemaVersion: number };
    expect(raw.schemaVersion).toBe(1);

    const reloaded = makeCatalog(filePath).agents.workModePresets();
    expect(reloaded).toEqual({
      presets: [
        { id: firstId, name: "日常开发", leadAgentId: "claude-code", workerAgentIds: ["agy", "codex"] },
        { id: second.presets[1]!.id, name: "轻量协作", leadAgentId: "codex", workerAgentIds: ["qwen-code"] },
      ],
      defaultPresetId: firstId,
    } satisfies WorkModePresetsDto);
  });

  it("已有的旧 agent-settings.json 照常读，且 updateSettings 后组合与默认不丢", () => {
    const filePath = join(tempDir("suduo-legacy-"), "agent-settings.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        defaultAgentId: "codex",
        agents: { "qwen-code": { enabled: false } },
      }),
    );

    const { agents } = makeCatalog(filePath);
    expect(agents.workModePresets()).toEqual({ presets: [], defaultPresetId: null });

    const created = agents.createWorkModePreset({
      name: "双人档",
      leadAgentId: "claude-code",
      workerAgentIds: ["agy"],
    });
    const presetId = created.presets[0]!.id;
    agents.setDefaultWorkMode({ presetId });

    // 改 Agent 设置后，分工组合和默认分工都在（内存和磁盘均不丢）。
    agents.updateSettings({ defaultAgentId: "claude-code", agents: [{ id: "agy", enabled: false }] });
    expect(agents.workModePresets()).toEqual({
      presets: [{ id: presetId, name: "双人档", leadAgentId: "claude-code", workerAgentIds: ["agy"] }],
      defaultPresetId: presetId,
    });
    expect(makeCatalog(filePath).agents.workModePresets()).toEqual({
      presets: [{ id: presetId, name: "双人档", leadAgentId: "claude-code", workerAgentIds: ["agy"] }],
      defaultPresetId: presetId,
    });
  });

  it("load() 丢弃非法项，按 createdAt 升序返回，且读回不过滤 catalog 里已不存在的 Agent id", () => {
    const filePath = join(tempDir("suduo-corrupt-"), "agent-settings.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        defaultAgentId: "codex",
        agents: {},
        defaultWorkModePresetId: "p-later",
        workModePresets: [
          null,
          "bad",
          { id: "", name: "空 id", leadAgentId: "codex", workerAgentIds: ["agy"], createdAt: 1 },
          { id: "no-lead", name: "空主理", leadAgentId: "  ", workerAgentIds: ["agy"], createdAt: 2 },
          { id: "bad-workers-type", leadAgentId: "codex", workerAgentIds: "agy", createdAt: 3 },
          { id: "bad-worker-elem", leadAgentId: "codex", workerAgentIds: ["agy", 42], createdAt: 4 },
          { id: "p-later", name: "后建的", leadAgentId: "removed-agent", workerAgentIds: ["legacy-worker"], createdAt: 200 },
          { id: "p-earlier", leadAgentId: "claude-code", workerAgentIds: ["agy"], createdAt: 100 },
        ],
      }),
    );

    const { agents } = makeCatalog(filePath);
    const snapshot = agents.workModePresets();
    expect(snapshot).toEqual({
      presets: [
        { id: "p-earlier", name: "", leadAgentId: "claude-code", workerAgentIds: ["agy"] },
        { id: "p-later", name: "后建的", leadAgentId: "removed-agent", workerAgentIds: ["legacy-worker"] },
      ],
      defaultPresetId: "p-later",
    });

    // updateSettings 写回后，只保留了合法项，且合法项和默认不丢。
    agents.updateSettings({ defaultAgentId: "claude-code" });
    expect(makeCatalog(filePath).agents.workModePresets()).toEqual(snapshot);
  });
});

describe("分工组合 HTTP 接口与校验", () => {
  const HOST = "127.0.0.1:8791";

  function setup() {
    const filePath = join(tempDir("suduo-presets-http-"), "agent-settings.json");
    let tick = 10_000;
    const { agents } = makeCatalog(filePath, () => (tick += 100));
    const context = createMinimalHttpContext(new IdleRuntime(), { agents });
    contexts.push(context);

    const req = (
      method: "GET" | "POST" | "PUT" | "DELETE",
      url: string,
      payload?: unknown,
      extraHeaders: Record<string, string> = {},
    ) =>
      context.server.inject({
        method,
        url,
        headers: {
          host: HOST,
          ...(method === "GET" ? {} : { origin: `http://${HOST}`, "idempotency-key": randomUUID() }),
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
          ...extraHeaders,
        },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });

    return { filePath, agents, req };
  }

  it("新建 → 读回 → 改名与换执行 Agent（保留顺序）→ 设默认 → 删默认后 defaultPresetId 变 null", async () => {
    const { req } = setup();

    const initial = await req("GET", "/api/v1/settings/work-mode-presets");
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ presets: [], defaultPresetId: null });

    const createPayload: SaveWorkModePresetRequest = {
      name: "  " + "a".repeat(75) + "  ",
      leadAgentId: "claude-code",
      workerAgentIds: ["agy", "claude-code", "agy", "codex", "claude-code"],
    };
    const created1 = await req("POST", "/api/v1/settings/work-mode-presets", createPayload);
    expect(created1.statusCode).toBe(200);
    const body1 = created1.json() as WorkModePresetsDto;
    expect(body1.presets).toHaveLength(1);
    const preset1: WorkModePresetDto = body1.presets[0]!;
    expect(preset1.name).toBe("a".repeat(60));
    expect(preset1.leadAgentId).toBe("claude-code");
    expect(preset1.workerAgentIds).toEqual(["agy", "codex"]);
    expect(body1.defaultPresetId).toBeNull();

    // 不传 name 时存空串
    const created2 = await req("POST", "/api/v1/settings/work-mode-presets", {
      leadAgentId: "codex",
      workerAgentIds: ["qwen-code"],
    });
    expect(created2.statusCode).toBe(200);
    const body2 = created2.json() as WorkModePresetsDto;
    expect(body2.presets).toHaveLength(2);
    const preset2 = body2.presets[1]!;
    expect(preset2.name).toBe("");

    // 改第一个组合的名字与执行 Agent，原 createdAt 保留，顺序仍在第一位
    const updated = await req("PUT", `/api/v1/settings/work-mode-presets/${preset1.id}`, {
      name: "  前端主力  ",
      leadAgentId: "claude-code",
      workerAgentIds: ["qwen-code", "agy", "qwen-code"],
    });
    expect(updated.statusCode).toBe(200);
    const updatedBody = updated.json() as WorkModePresetsDto;
    expect(updatedBody.presets).toEqual([
      { id: preset1.id, name: "前端主力", leadAgentId: "claude-code", workerAgentIds: ["qwen-code", "agy"] },
      { id: preset2.id, name: "", leadAgentId: "codex", workerAgentIds: ["qwen-code"] },
    ]);

    // 设默认组合为 preset1
    const setDefaultPayload: SetDefaultWorkModeRequest = { presetId: preset1.id };
    const setDefault = await req("PUT", "/api/v1/settings/work-mode-default", setDefaultPayload);
    expect(setDefault.statusCode).toBe(200);
    expect((setDefault.json() as WorkModePresetsDto).defaultPresetId).toBe(preset1.id);

    // 删非默认组合（preset2），默认不变
    const deletedOther = await req("DELETE", `/api/v1/settings/work-mode-presets/${preset2.id}`);
    expect(deletedOther.statusCode).toBe(200);
    expect(deletedOther.json()).toEqual({
      presets: [{ id: preset1.id, name: "前端主力", leadAgentId: "claude-code", workerAgentIds: ["qwen-code", "agy"] }],
      defaultPresetId: preset1.id,
    });

    // 删默认组合（preset1），defaultPresetId 清成 null
    const deletedDefault = await req("DELETE", `/api/v1/settings/work-mode-presets/${preset1.id}`);
    expect(deletedDefault.statusCode).toBe(200);
    expect(deletedDefault.json()).toEqual({ presets: [], defaultPresetId: null });

    // 删不存在的组合也照常返回 200
    const deletedMissing = await req("DELETE", "/api/v1/settings/work-mode-presets/does-not-exist");
    expect(deletedMissing.statusCode).toBe(200);
    expect(deletedMissing.json()).toEqual({ presets: [], defaultPresetId: null });

    // 设默认回 null（单独做）
    const setNull = await req("PUT", "/api/v1/settings/work-mode-default", { presetId: null });
    expect(setNull.statusCode).toBe(200);
    expect(setNull.json()).toEqual({ presets: [], defaultPresetId: null });
  });

  it("校验失败返回正确状态码与中英文报错", async () => {
    const { req } = setup();

    // 不认识的主理 → 400（不能是 404）
    const badLeadZh = await req(
      "POST",
      "/api/v1/settings/work-mode-presets",
      { leadAgentId: "nope", workerAgentIds: ["agy"] },
      { "x-suduo-locale": "zh-CN" },
    );
    expect(badLeadZh.statusCode).toBe(400);
    expect(badLeadZh.json()).toMatchObject({ error: { code: "VALIDATION_ERROR", message: "主理 Agent 不认识，请选列表里已有的 Agent" } });

    const badLeadEn = await req(
      "POST",
      "/api/v1/settings/work-mode-presets",
      { leadAgentId: "nope", workerAgentIds: ["agy"] },
      { "x-suduo-locale": "en" },
    );
    expect(badLeadEn.statusCode).toBe(400);
    expect(badLeadEn.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR", message: "Unrecognized lead agent; pick an agent from the list" },
    });

    // 空执行 → 400
    const emptyWorkers = await req("POST", "/api/v1/settings/work-mode-presets", {
      leadAgentId: "claude-code",
      workerAgentIds: [],
    });
    expect(emptyWorkers.statusCode).toBe(400);
    expect((emptyWorkers.json() as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

    // 执行只有主理自己（整理后为空）→ 400
    const selfOnly = await req(
      "POST",
      "/api/v1/settings/work-mode-presets",
      { leadAgentId: "claude-code", workerAgentIds: ["claude-code", "claude-code"] },
      { "x-suduo-locale": "en" },
    );
    expect(selfOnly.statusCode).toBe(400);
    expect(selfOnly.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR", message: "Pick at least one recognized execution agent (excluding the lead agent)" },
    });

    // 执行含不认识的 Agent → 400
    const unknownWorker = await req("POST", "/api/v1/settings/work-mode-presets", {
      leadAgentId: "claude-code",
      workerAgentIds: ["agy", "unknown-worker"],
    });
    expect(unknownWorker.statusCode).toBe(400);
    expect((unknownWorker.json() as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

    // 改不存在的组合 → 404
    const updateMissing = await req(
      "PUT",
      "/api/v1/settings/work-mode-presets/missing-id",
      { leadAgentId: "claude-code", workerAgentIds: ["agy"] },
      { "x-suduo-locale": "zh-CN" },
    );
    expect(updateMissing.statusCode).toBe(404);
    expect(updateMissing.json()).toMatchObject({ error: { code: "NOT_FOUND", message: "这个分工组合不存在" } });

    // 设不存在的默认组合 → 400
    const badDefault = await req(
      "PUT",
      "/api/v1/settings/work-mode-default",
      { presetId: "missing-id" },
      { "x-suduo-locale": "en" },
    );
    expect(badDefault.statusCode).toBe(400);
    expect(badDefault.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR", message: "This work mode preset doesn't exist" },
    });
  });
});
