import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentDto, AgentRuntime, AgentUpdateDto, AgentUpdatesDto, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { ApiError } from "../src/application/api-error.js";
import { AgentUpdateService, type UpdateCatalog } from "../src/application/agents/agent-update-service.js";
import { displayCommand, npmPrefix, planUpgrade, spawnUpgrade, type PlanUpgradeOptions, type UpgradeSpawn } from "../src/application/agents/agent-upgrade-runner.js";
import { AgentCatalogService } from "../src/application/agents/agent-catalog-service.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { AGENT_CATALOG } from "../src/application/agents/catalog.js";
import type { ProxyFetch } from "../src/infrastructure/http/proxy-fetch.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 需求「Agent 版本检查与一键升级」、ADR-0035。 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-agent-update-"));
  dirs.push(dir);
  return dir;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("配置表：哪些 Agent 能升级", () => {
  it("Claude Code、agy、Copilot、OpenCode、Qwen、Cursor 能升级；Codex、Kimi 不能；只有前四家查得到最新版本", () => {
    const upgradable = AGENT_CATALOG.filter((agent) => agent.update !== undefined).map((agent) => agent.id);
    expect(upgradable).toEqual(["claude-code", "copilot", "agy", "cursor", "opencode", "qwen-code"]);
    expect(AGENT_CATALOG.filter((agent) => agent.update?.latest != null).map((agent) => agent.id)).toEqual(["claude-code", "copilot", "opencode", "qwen-code"]);
  });
});

describe("升级命令怎么跑（agent-upgrade-runner）", () => {
  it("自带升级命令：直接用这家的可执行文件；展示名去掉路径", () => {
    expect(planUpgrade({ kind: "self", args: ["update"] }, "/Users/u/.local/bin/claude", { platform: "darwin" })).toEqual({
      kind: "run",
      file: "/Users/u/.local/bin/claude",
      args: ["update"],
      display: "claude update",
    });
    expect(displayCommand({ kind: "self", args: ["update"] }, "C:\\tools\\agy.exe", "win32")).toBe("agy update");
  });

  it("npm 包：顺着真实路径找到 prefix，用同一 prefix 的 npm；目录不可写不跑（needs_elevation），不是 npm 装的不跑（unknown_install）", () => {
    const command = { kind: "npm-global" as const, packageName: "@qwen-code/qwen-code" };
    const base = {
      platform: "darwin" as const,
      realpath: () => "/opt/node/lib/node_modules/@qwen-code/qwen-code/cli.js",
      isExecutable: (file: string) => file === "/opt/node/bin/npm",
    };
    expect(planUpgrade(command, "/opt/node/bin/qwen", { ...base, isWritable: () => true })).toEqual({
      kind: "run",
      file: "/opt/node/bin/npm",
      args: ["install", "-g", "@qwen-code/qwen-code@latest"],
      display: "npm install -g @qwen-code/qwen-code@latest",
    });
    expect(planUpgrade(command, "/opt/node/bin/qwen", { ...base, isWritable: () => false })).toEqual({
      kind: "manual",
      reasonCode: "needs_elevation",
      command: "npm install -g @qwen-code/qwen-code@latest",
    });
    expect(planUpgrade(command, "/usr/local/bin/qwen", { ...base, realpath: () => "/opt/homebrew/Cellar/qwen/bin/qwen", isWritable: () => true })).toMatchObject({
      kind: "manual",
      reasonCode: "unknown_install",
    });
    // prefix 里没有 npm：按 PATH 找；也找不到就不跑。
    expect(planUpgrade(command, "/opt/node/bin/qwen", { ...base, isExecutable: () => false, isWritable: () => true, resolveNpm: () => "/usr/bin/npm" })).toMatchObject({
      kind: "run",
      file: "/usr/bin/npm",
    });
    expect(planUpgrade(command, "/opt/node/bin/qwen", { ...base, isExecutable: () => false, isWritable: () => true, resolveNpm: () => null })).toMatchObject({
      kind: "manual",
      reasonCode: "unknown_install",
    });
  });

  it.skipIf(process.platform === "win32")("超时结束整个进程组：子进程占着输出管道也不会一直停在「升级中」", async () => {
    const started = Date.now();
    const result = await spawnUpgrade("/bin/sh", ["-c", "sleep 30 & sleep 30"], { env: process.env, timeoutMs: 200, onOutput: () => undefined });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("Windows 的 npm prefix", () => {
    expect(npmPrefix("C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@github\\copilot\\index.js", "@github/copilot", "win32")).toBe("C:\\Users\\u\\AppData\\Roaming\\npm");
    expect(npmPrefix("/a/b/c", "@github/copilot", "linux")).toBeNull();
  });
});

interface FakeAgent {
  version: string | null;
  installed?: boolean;
  /** 升级（recheck）后读到的版本。 */
  after?: string | null;
  autoUpgrade?: boolean;
}

function setup(options: {
  agents: Record<string, FakeAgent>;
  latest?: Record<string, string | null>;
  spawn?: UpgradeSpawn;
  live?: Record<string, number>;
  filePath?: string | null;
  afterUpgrade?: (agentId: string) => Promise<void>;
  channel?: "latest" | "stable";
  plan?: PlanUpgradeOptions;
}) {
  const fetched: string[] = [];
  const fetch: ProxyFetch = async (url) => {
    fetched.push(url);
    const key = url.startsWith("https://downloads.claude.ai/") ? "claude-code" : url.replace("https://registry.npmjs.org/", "").replace("/latest", "");
    const version = options.latest?.[key];
    if (version === undefined || version === null) return response(404, "");
    return response(200, key === "claude-code" ? `${version}\n` : JSON.stringify({ version }));
  };
  const rechecked: string[] = [];
  const catalog: UpdateCatalog = {
    descriptors: () => AGENT_CATALOG,
    descriptor: (agentId) => {
      const found = AGENT_CATALOG.find((agent) => agent.id === agentId);
      if (found === undefined) throw new ApiError(404, "NOT_FOUND", (t) => t.http.agentNotFound(agentId));
      return found;
    },
    executablePath: (agentId) => (options.agents[agentId]?.installed === false || options.agents[agentId] === undefined ? null : `/bin/${binary(agentId)}`),
    agentStatus: async (agentId) => status(agentId, options.agents[agentId]),
    recheck: async (agentId) => {
      rechecked.push(agentId);
      const agent = options.agents[agentId]!;
      if (agent.after !== undefined) agent.version = agent.after;
      return status(agentId, agent);
    },
    autoUpgradeEnabled: (agentId) => options.agents[agentId]?.autoUpgrade === true,
  };
  const runs: Array<{ file: string; args: readonly string[] }> = [];
  const spawn: UpgradeSpawn =
    options.spawn ??
    (async (_file, _args, run) => {
      run.onOutput("upgraded\n");
      return { exitCode: 0, timedOut: false, spawnError: null };
    });
  let now = 1_000;
  const service = new AgentUpdateService({
    agents: catalog,
    fetch,
    env: () => ({}),
    filePath: options.filePath ?? null,
    liveProcesses: (agentId) => options.live?.[agentId] ?? 0,
    spawn: async (file, args, run) => {
      runs.push({ file, args });
      return spawn(file, args, run);
    },
    plan: options.plan ?? { realpath: (file) => `/opt/node/lib/node_modules/${npmPackage(file)}/cli.js`, isWritable: () => true, isExecutable: () => true },
    platform: "darwin",
    now: () => (now += 10),
    ...(options.afterUpgrade === undefined ? {} : { afterUpgrade: options.afterUpgrade }),
    claudeChannel: async () => options.channel ?? "latest",
  });
  return { service, fetched, runs, rechecked };
}

function binary(agentId: string): string {
  return AGENT_CATALOG.find((agent) => agent.id === agentId)!.binaryNames[0]!;
}

function npmPackage(file: string): string {
  const id = AGENT_CATALOG.find((agent) => file.endsWith(`/${agent.binaryNames[0]}`))?.update?.command;
  return id?.kind === "npm-global" ? id.packageName : "unknown";
}

function status(agentId: string, agent: FakeAgent | undefined): AgentDto {
  const installed = agent !== undefined && agent.installed !== false;
  return {
    id: agentId,
    status: installed ? "installed" : "not_installed",
    version: installed ? agent.version : null,
  } as AgentDto;
}

function response(statusCode: number, body: string) {
  return { status: statusCode, headers: { get: () => null }, text: async () => body, arrayBuffer: async () => new ArrayBuffer(0) };
}

async function settle(service: AgentUpdateService, agentId: string) {
  for (let index = 0; index < 50; index += 1) {
    const dto = await service.status(agentId);
    if (dto.job?.state !== "running") return dto;
    await flush();
  }
  throw new Error("upgrade did not finish");
}

describe("AgentUpdateService", () => {
  it("只列已安装、能升级的；打开设置页时查最新版本（Claude 按更新渠道，npm 查 latest），比本机新就标出来", async () => {
    const { service, fetched } = setup({
      agents: { "claude-code": { version: "2.1.284" }, agy: { version: "1.5.25" }, copilot: { version: "1.0.121" }, codex: { version: "0.159.2" } },
      latest: { "claude-code": "2.1.332", "@github/copilot": "1.0.121" },
      channel: "stable",
    });
    const first = await service.overview(true);
    expect(first.agents.map((agent) => agent.agentId)).toEqual(["claude-code", "copilot", "agy"]);
    await flush();
    await flush();
    expect([...fetched].sort()).toEqual(["https://downloads.claude.ai/claude-code-releases/stable", "https://registry.npmjs.org/@github/copilot/latest"]);
    const after = Object.fromEntries((await service.overview(false)).agents.map((agent) => [agent.agentId, agent]));
    expect(after["claude-code"]).toMatchObject({ currentVersion: "2.1.284", latestVersion: "2.1.332", updateAvailable: true, latestKnownSource: true, command: "claude update" });
    expect(after["copilot"]).toMatchObject({ latestVersion: "1.0.121", updateAvailable: false, command: "npm install -g @github/copilot@latest" });
    // agy 没有公开的版本接口：不知道有没有新版本，只给「检查并升级」。
    expect(after["agy"]).toMatchObject({ latestVersion: null, updateAvailable: null, latestKnownSource: false, command: "agy update" });
  });

  it("手动升级：跑官方命令、输出可见、重新检测拿新版本；成功后跑 afterUpgrade（Claude 刷新模型），记下还在用旧版本的进程数", async () => {
    const probed: string[] = [];
    const { service, runs, rechecked } = setup({
      agents: { "claude-code": { version: "2.1.284", after: "2.1.337" } },
      live: { "claude-code": 2 },
      afterUpgrade: async (agentId) => {
        probed.push(agentId);
      },
    });
    const started = await service.upgrade("claude-code");
    expect(started.job?.state).toBe("running");
    const done = await settle(service, "claude-code");
    expect(runs).toEqual([{ file: "/bin/claude", args: ["update"] }]);
    expect(rechecked).toEqual(["claude-code"]);
    expect(probed).toEqual(["claude-code"]);
    expect(done.job).toMatchObject({ state: "succeeded", origin: "user", fromVersion: "2.1.284", toVersion: "2.1.337", staleProcesses: 2, reasonCode: null });
    expect(done.job?.output).toContain("$ claude update");
    expect(done.job?.output).toContain("upgraded");
    expect(done.lastUpgradedAt).not.toBeNull();
  });

  it("正在升级时再点：回进行中的那一次，不另起（不是拒绝）", async () => {
    let release: () => void = () => undefined;
    const { service, runs } = setup({
      agents: { agy: { version: "1.5.25" } },
      spawn: () => new Promise((resolve) => (release = () => resolve({ exitCode: 0, timedOut: false, spawnError: null }))),
    });
    const first = await service.upgrade("agy");
    await flush();
    const second = await service.upgrade("agy");
    expect(second.job?.id).toBe(first.job?.id);
    release();
    await settle(service, "agy");
    expect(runs).toHaveLength(1);
  });

  it("失败：退出码非 0 给 exit_nonzero 与可复制的命令；要提权的不运行（needs_elevation）", async () => {
    const failing = setup({
      agents: { opencode: { version: "1.18.0" } },
      spawn: async (_file, _args, run) => {
        run.onOutput("EACCES\n");
        return { exitCode: 1, timedOut: false, spawnError: null };
      },
    });
    await failing.service.upgrade("opencode");
    expect((await settle(failing.service, "opencode")).job).toMatchObject({ state: "failed", reasonCode: "exit_nonzero", manualCommand: "opencode upgrade" });

    const elevated = setup({
      agents: { "qwen-code": { version: "0.25.0" } },
      plan: { realpath: () => "/usr/lib/node_modules/@qwen-code/qwen-code/cli.js", isWritable: () => false, isExecutable: () => true },
    });
    await elevated.service.upgrade("qwen-code");
    expect((await settle(elevated.service, "qwen-code")).job).toMatchObject({
      state: "failed",
      reasonCode: "needs_elevation",
      manualCommand: "npm install -g @qwen-code/qwen-code@latest",
    });
    expect(elevated.runs).toEqual([]);
  });

  it("命令说成功了、版本却没跟上查到的最新版本（Homebrew 等管着的安装）：算失败 not_updated，自动升级不再重跑这个版本", async () => {
    const { service, runs } = setup({
      agents: { "claude-code": { version: "2.1.284", after: "2.1.284", autoUpgrade: true } },
      latest: { "claude-code": "2.1.337" },
    });
    await service.checkAll();
    expect((await settle(service, "claude-code")).job).toMatchObject({ origin: "auto", state: "failed", reasonCode: "not_updated", manualCommand: "claude update" });
    await service.checkAll();
    expect(runs).toHaveLength(1);
  });

  it("Codex、Kimi 不能升级（400），不认识的 Agent 404", async () => {
    const { service } = setup({ agents: {} });
    await expect(service.upgrade("codex")).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.upgrade("kimi-code")).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.upgrade("nope")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("自动升级：开关开着、有新版本、没有运行中的进程才升；有进程就等下次；失败过的版本不再自动重试", async () => {
    const agents: Record<string, FakeAgent> = {
      "claude-code": { version: "2.1.284", autoUpgrade: true },
      copilot: { version: "1.0.93", autoUpgrade: false },
    };
    const live: Record<string, number> = { "claude-code": 1 };
    let exitCode = 1;
    const { service, runs } = setup({
      agents,
      live,
      latest: { "claude-code": "2.1.337", "@github/copilot": "1.0.121" },
      spawn: async () => {
        if (exitCode === 0) agents["claude-code"]!.version = "2.1.337";
        return { exitCode, timedOut: false, spawnError: null };
      },
    });
    await service.checkAll();
    expect(runs).toEqual([]);
    live["claude-code"] = 0;
    await service.checkAll();
    expect((await settle(service, "claude-code")).job).toMatchObject({ origin: "auto", state: "failed" });
    expect(runs).toHaveLength(1);
    // 同一个目标版本失败过：不再自动重试；手动照样能点。
    exitCode = 0;
    await service.checkAll();
    expect(runs).toHaveLength(1);
    await service.upgrade("claude-code");
    expect((await settle(service, "claude-code")).job).toMatchObject({ origin: "user", state: "succeeded" });
  });

  it("记录落盘：重启后详情页仍能看到上次升级（不含输出）与最近一次成功的时间", async () => {
    const filePath = join(tempDir(), "agent-updates.json");
    const first = setup({ agents: { agy: { version: "1.5.25", after: "1.5.30" } }, filePath });
    await first.service.upgrade("agy");
    await settle(first.service, "agy");
    expect(JSON.parse(readFileSync(filePath, "utf8")).agents.agy.lastJob.output).toBe("");
    const second = setup({ agents: { agy: { version: "1.5.30" } }, filePath });
    const dto = await second.service.status("agy");
    expect(dto.job).toMatchObject({ state: "succeeded", toVersion: "1.5.30", output: "" });
    expect(dto.lastUpgradedAt).not.toBeNull();
  });
});

describe("自动升级开关的校验", () => {
  it("只有查得到最新版本的 Agent 能打开；关掉总可以；设置里读得回", () => {
    const agents = new AgentCatalogService({ store: new AgentSettingsStore(join(tempDir(), "agent-settings.json")), codexBin: "/bundled/codex", resolve: () => null });
    expect(agents.updateSettings({ agents: [{ id: "claude-code", autoUpgrade: true }] }).agents.find((agent) => agent.id === "claude-code")?.autoUpgrade).toBe(true);
    expect(agents.autoUpgradeEnabled("claude-code")).toBe(true);
    expect(() => agents.updateSettings({ agents: [{ id: "agy", autoUpgrade: true }] })).toThrow(/agy|Antigravity/i);
    expect(() => agents.updateSettings({ agents: [{ id: "codex", autoUpgrade: true }] })).toThrow();
    expect(agents.updateSettings({ agents: [{ id: "agy", autoUpgrade: false }] }).agents.find((agent) => agent.id === "agy")?.autoUpgrade).toBe(false);
  });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = { threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: "thread-1" }, role: "primary" as const, metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(): Promise<StartTurnResult> {
    return { turnRef: { threadId: "thread-1", turnId: "turn-1" }, acceptedAt: Date.now() };
  }
  async approve() {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe() {}
}

describe("接口", () => {
  it("GET /api/v1/agents/updates、POST / GET /api/v1/agents/:id/upgrade；不能升级的 400、不认识的 404", async () => {
    const { service } = setup({ agents: { agy: { version: "1.5.25", after: "1.5.30" } } });
    const context = createMinimalHttpContext(new IdleRuntime(), {
      agents: new AgentCatalogService({ store: new AgentSettingsStore(join(tempDir(), "agent-settings.json")), codexBin: "/bundled/codex", resolve: () => null }),
      agentUpdates: service,
    });
    try {
      const host = "127.0.0.1:8790";
      const write = { host, origin: `http://${host}`, "content-type": "application/json" };
      const list = await context.server.inject({ method: "GET", url: "/api/v1/agents/updates?refresh=true", headers: { host } });
      expect((list.json() as AgentUpdatesDto).agents.map((agent) => agent.agentId)).toEqual(["agy"]);
      const started = await context.server.inject({ method: "POST", url: "/api/v1/agents/agy/upgrade", headers: { ...write, "idempotency-key": "u1" }, payload: {} });
      expect(started.statusCode).toBe(200);
      expect((started.json() as AgentUpdateDto).job?.state).toBe("running");
      await settle(service, "agy");
      const polled = await context.server.inject({ method: "GET", url: "/api/v1/agents/agy/upgrade", headers: { host } });
      expect((polled.json() as AgentUpdateDto).job).toMatchObject({ state: "succeeded", toVersion: "1.5.30" });
      const codex = await context.server.inject({ method: "POST", url: "/api/v1/agents/codex/upgrade", headers: { ...write, "idempotency-key": "u2" }, payload: {} });
      expect(codex.statusCode).toBe(400);
      const nope = await context.server.inject({ method: "GET", url: "/api/v1/agents/nope/upgrade", headers: { host } });
      expect(nope.statusCode).toBe(404);
    } finally {
      await context.close();
    }
  });
});
