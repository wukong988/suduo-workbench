import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, CodexAccountDto, JsonValue, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { AgentCatalogService, codexSource, parseClaudeAuthMethod, parseClaudeLoggedIn } from "../src/application/agents/agent-catalog-service.js";
import type { AgentExec, AgentExecResult } from "../src/application/agents/agent-exec.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { geminiFolderTrust } from "../src/application/agents/folder-trust.js";
import { ModelProviderService, type ModelProviderControlPlane } from "../src/application/model-provider-service.js";
import { agentKeyRef, LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { AgentNotReadyError } from "../src/infrastructure/runtime/agent-not-ready.js";
import { createMinimalHttpContext, postJson } from "./helpers/minimal-http-context.js";

/** Agent 接入整合 A3：Codex 真实就绪、Claude 状态解析、目录信任、未就绪不拒绝（需求 D4 / 4.5 / R6，技术设计 D-T2 / D-T8）。 */

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ok = (stdout: string): AgentExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, spawnError: null });
const KEY = "sk-test-0123456789abcdef";

function codexCatalog(account: (() => Promise<Pick<CodexAccountDto, "mode" | "requiresOpenaiAuth">>) | undefined, options: { suDuoKey?: boolean; now?: () => number } = {}) {
  const dir = tempDir("suduo-a3-");
  const store = new AgentSettingsStore(join(dir, "agent-settings.json"));
  const secrets = new LocalSecretStore(join(dir, "secrets", "access.json"));
  if (options.suDuoKey === true) {
    store.update({ agents: [{ id: "codex", access: "suduo_key" }] });
    secrets.set(agentKeyRef("codex"), KEY);
  }
  let reads = 0;
  const agents = new AgentCatalogService({
    store,
    secrets,
    codexBin: "/bundled/codex",
    exec: (async () => ok("codex-cli 0.159.2")) as unknown as AgentExec,
    resolve: () => null,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(account === undefined
      ? {}
      : {
          codexAccount: () => {
            reads += 1;
            return account();
          },
        }),
  });
  return { agents, reads: () => reads };
}

describe("Codex 真实就绪（A3，D-T2）", () => {
  it("ChatGPT 登录 = 就绪 · 订阅；API Key = 就绪 · Codex 自己的 Key", async () => {
    const chatgpt = codexCatalog(async () => ({ mode: "chatgpt", requiresOpenaiAuth: true }));
    expect(await chatgpt.agents.agentStatus("codex")).toMatchObject({ status: "ready", reasonCode: null, effectiveSource: "subscription" });
    const apiKey = codexCatalog(async () => ({ mode: "apiKey", requiresOpenaiAuth: true }));
    expect(await apiKey.agents.agentStatus("codex")).toMatchObject({ status: "ready", effectiveSource: "agent_key" });
  });

  it("要 OpenAI 登录却没登录 = 需要登录（not_logged_in）；自定义服务商（不要 OpenAI 登录）= 就绪", async () => {
    const none = codexCatalog(async () => ({ mode: "none", requiresOpenaiAuth: true }));
    expect(await none.agents.agentStatus("codex")).toMatchObject({ status: "auth_required", reasonCode: "not_logged_in", effectiveSource: "unknown" });
    const custom = codexCatalog(async () => ({ mode: "none", requiresOpenaiAuth: false }));
    expect(await custom.agents.agentStatus("codex")).toMatchObject({ status: "ready", effectiveSource: "agent_key" });
  });

  it("选了 SuDuo 保管的 Key 且 Key 在：直接就绪，不读 Codex 的账号", async () => {
    const catalog = codexCatalog(async () => ({ mode: "none", requiresOpenaiAuth: true }), { suDuoKey: true });
    expect(await catalog.agents.agentStatus("codex")).toMatchObject({ status: "ready", effectiveSource: "suduo_key" });
    expect(catalog.reads()).toBe(0);
  });

  it("读账号失败：已安装 + 没能确认登录状态（不挡人）", async () => {
    const catalog = codexCatalog(async () => {
      throw new Error("codex app-server exited");
    });
    expect(await catalog.agents.agentStatus("codex")).toMatchObject({ status: "installed", reasonCode: "auth_check_failed" });
  });

  it("账号随检测缓存：列表反复取只读一次；重新检测、登录方式变了（forget）才再读", async () => {
    let now = 1_000;
    const catalog = codexCatalog(async () => ({ mode: "none", requiresOpenaiAuth: true }), { now: () => now });
    await catalog.agents.list();
    await catalog.agents.list();
    expect(catalog.reads()).toBe(1);
    await catalog.agents.recheck("codex");
    expect(catalog.reads()).toBe(2);
    catalog.agents.forget("codex");
    await catalog.agents.agentStatus("codex");
    expect(catalog.reads()).toBe(3);
    // 未就绪缓存 1 分钟。
    now += 61_000;
    await catalog.agents.agentStatus("codex");
    expect(catalog.reads()).toBe(4);
  });

  it("没接账号读取（旧的测试工厂）：照旧就绪", async () => {
    expect(await codexCatalog(undefined).agents.agentStatus("codex")).toMatchObject({ status: "ready", effectiveSource: "unknown" });
  });

  it("生效来源映射", () => {
    expect(codexSource({ mode: "other", requiresOpenaiAuth: true })).toBe("agent_key");
    expect(codexSource({ mode: "none", requiresOpenaiAuth: true })).toBe("unknown");
  });
});

describe("Claude 状态解析更稳（A3）", () => {
  it("前后夹着别的输出也能取到 JSON；读不出仍为 null", () => {
    const noisy = `Checking…\n${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "x@y" })}\n(update available)\n`;
    expect(parseClaudeLoggedIn(noisy)).toBe(true);
    expect(parseClaudeAuthMethod(noisy)).toBe("claude.ai");
    expect(parseClaudeLoggedIn(`  ${JSON.stringify({ loggedIn: false })}`)).toBe(false);
    expect(parseClaudeLoggedIn("Logged in as someone")).toBeNull();
    expect(parseClaudeLoggedIn("{ not json }")).toBeNull();
    expect(parseClaudeLoggedIn("[1, 2]")).toBeNull();
    expect(parseClaudeLoggedIn("} {")).toBeNull();
  });
});

describe("Gemini 目录信任（A3，需求 4.5）", () => {
  const files = (table: Record<string, string>) => ({
    exists: (file: string) => file in table,
    read: (file: string) => {
      const content = table[file];
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
    realpath: (file: string) => file,
  });
  const LIST = "/home/u/.gemini/trustedFolders.json";
  const trust = (dir: string, table: Record<string, string>, env: NodeJS.ProcessEnv = {}) =>
    geminiFolderTrust(dir, { env, platform: "linux", home: "/home/u", ...files(table) });

  it("按 trustedFolders.json 最长匹配：TRUST_FOLDER 信任子目录，TRUST_PARENT 信任上一级，DO_NOT_TRUST 不信任，不匹配为不信任", () => {
    const table = { [LIST]: JSON.stringify({ "/work": "TRUST_FOLDER", "/work/secret": "DO_NOT_TRUST", "/repos/a/marker": "TRUST_PARENT" }) };
    expect(trust("/work/app", table)).toBe("trusted");
    expect(trust("/work/secret/x", table)).toBe("untrusted");
    expect(trust("/repos/a", table)).toBe("trusted");
    expect(trust("/repos/b", table)).toBe("untrusted");
    expect(trust("/workspace", table)).toBe("untrusted");
  });

  it("没把握就不下结论：清单不存在、读不懂、有系统级设置时为 unknown；环境变量优先", () => {
    expect(trust("/work", {})).toBe("unknown");
    expect(trust("/work", { [LIST]: "// 注释\n{}" })).toBe("unknown");
    expect(trust("/work", { [LIST]: JSON.stringify({ "/work": "MAYBE" }) })).toBe("unknown");
    expect(trust("/work", { [LIST]: "{}", "/etc/gemini-cli/settings.json": "{}" })).toBe("unknown");
    expect(trust("/work", { [LIST]: "{}" }, { GEMINI_CLI_TRUST_WORKSPACE: "true" })).toBe("trusted");
    expect(trust("/work", { [LIST]: JSON.stringify({ "/work": "TRUST_FOLDER" }) }, { GEMINI_RESTRICTED_MODE: "true" })).toBe("untrusted");
    expect(trust("/work", { "/x/list.json": JSON.stringify({ "/work": "TRUST_FOLDER" }) }, { GEMINI_CLI_TRUSTED_FOLDERS_PATH: "/x/list.json" })).toBe("trusted");
  });

  it("macOS 上不分大小写", () => {
    const table = { "/Users/u/.gemini/trustedFolders.json": JSON.stringify({ "/Users/U/Code": "TRUST_FOLDER" }) };
    expect(geminiFolderTrust("/users/u/code/app", { env: {}, platform: "darwin", home: "/Users/u", ...files(table) })).toBe("trusted");
  });

  it("接口：只有 Gemini 查，别家为 not_applicable；路径要是绝对路径", async () => {
    const dir = tempDir("suduo-a3-trust-");
    const agents = new AgentCatalogService({
      store: new AgentSettingsStore(join(dir, "agent-settings.json")),
      codexBin: "/bundled/codex",
      exec: (async () => ok("1.0.0")) as unknown as AgentExec,
      resolve: () => null,
      folderTrust: () => "untrusted",
    });
    const context = createMinimalHttpContext(new IdleRuntime(), { agents });
    contexts.push(context);
    const get = (url: string) => context.server.inject({ method: "GET", url, headers: { host: "127.0.0.1:8790" } });
    expect((await get("/api/v1/agents/gemini/folder-trust?path=%2Fwork%2Fapp")).json()).toEqual({ state: "untrusted" });
    expect((await get("/api/v1/agents/codex/folder-trust?path=%2Fwork%2Fapp")).json()).toEqual({ state: "not_applicable" });
    expect((await get("/api/v1/agents/gemini/folder-trust?path=work")).statusCode).toBe(400);
    expect((await get("/api/v1/agents/gemini/folder-trust")).statusCode).toBe(400);
    expect((await get("/api/v1/agents/nope/folder-trust?path=%2Fwork")).statusCode).toBe(404);
  });
});

const contexts: Array<ReturnType<typeof createMinimalHttpContext>> = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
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

describe("未就绪不拒绝（A3，D4 / R6 / D-T8）", () => {
  it("建会话不看检测状态：Agent 显示「需要登录」也照常建出会话（第一个回合失败时再引导）", async () => {
    const catalog = codexCatalog(async () => ({ mode: "none", requiresOpenaiAuth: true }));
    expect((await catalog.agents.agentStatus("codex")).status).toBe("auth_required");
    const context = createMinimalHttpContext(new IdleRuntime(), { agents: catalog.agents });
    contexts.push(context);
    const base = await context.listen();
    const project = await postJson(base, "/api/v1/projects", "project-key", { rootPath: context.projectRoot, name: "p" });
    const projectId = ((await project.json()) as { id: string }).id;
    const created = await postJson(base, `/api/v1/projects/${projectId}/sessions`, "s1", { agentId: "codex" });
    expect(created.status, await created.clone().text()).toBe(201);
  });

  it("真跑不起来（找不到可执行文件）照旧 400 AGENT_NOT_READY，reason = not_installed", async () => {
    class MissingRuntime extends IdleRuntime {
      override async startThread(): Promise<StartThreadResult> {
        throw new AgentNotReadyError("codex", "Codex", "not_installed", "not on PATH");
      }
    }
    const context = createMinimalHttpContext(new MissingRuntime());
    contexts.push(context);
    const base = await context.listen();
    const project = await postJson(base, "/api/v1/projects", "project-key", { rootPath: context.projectRoot, name: "p" });
    const projectId = ((await project.json()) as { id: string }).id;
    const response = await postJson(base, `/api/v1/projects/${projectId}/sessions`, "s1", {});
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string; details: unknown } }).error).toMatchObject({
      code: "AGENT_NOT_READY",
      details: { agentId: "codex", reason: "not_installed" },
    });
  });
});

describe("A3 复核：检测缓存的作废与在途检测", () => {
  function deferred<T>() {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  }

  it("forget 之前开始的检测：结果照样回给等它的人，但不写缓存，下次重新检测（登录前开始的检测不把「需要登录」写回去）", async () => {
    const stale = deferred<Pick<CodexAccountDto, "mode" | "requiresOpenaiAuth">>();
    let calls = 0;
    const catalog = codexCatalog(() => {
      calls += 1;
      return calls === 1 ? stale.promise : Promise.resolve({ mode: "chatgpt", requiresOpenaiAuth: true });
    });
    const before = catalog.agents.agentStatus("codex");
    await new Promise((resolve) => setTimeout(resolve, 0));
    catalog.agents.forget("codex");
    // 作废后再取：不复用旧的在途检测，重新读一次账号（已登录）。
    expect(await catalog.agents.agentStatus("codex")).toMatchObject({ status: "ready", effectiveSource: "subscription" });
    // 旧检测这时才回来（登录前读的）：回给它的调用方，但不写缓存。
    stale.resolve({ mode: "none", requiresOpenaiAuth: true });
    expect((await before).status).toBe("auth_required");
    expect(await catalog.agents.agentStatus("codex")).toMatchObject({ status: "ready" });
    expect(calls).toBe(2);
  });

  it("强制重新检测不复用之前开始的检测", async () => {
    const slow = deferred<Pick<CodexAccountDto, "mode" | "requiresOpenaiAuth">>();
    let calls = 0;
    const catalog = codexCatalog(() => {
      calls += 1;
      return calls === 1 ? slow.promise : Promise.resolve({ mode: "chatgpt", requiresOpenaiAuth: true });
    });
    void catalog.agents.agentStatus("codex");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await catalog.agents.recheck("codex")).toMatchObject({ status: "ready" });
    expect(calls).toBe(2);
    slow.resolve({ mode: "none", requiresOpenaiAuth: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await catalog.agents.agentStatus("codex")).toMatchObject({ status: "ready" });
  });

  it("没能确认登录状态（auth_check_failed）按 1 分钟缓存", async () => {
    let now = 1_000;
    const catalog = codexCatalog(async () => {
      throw new Error("app-server exited");
    }, { now: () => now });
    expect((await catalog.agents.agentStatus("codex")).reasonCode).toBe("auth_check_failed");
    now += 30_000;
    await catalog.agents.agentStatus("codex");
    expect(catalog.reads()).toBe(1);
    now += 31_000;
    await catalog.agents.agentStatus("codex");
    expect(catalog.reads()).toBe(2);
  });

  it("GET /api/v1/agents/:id：一家的状态，有缓存用缓存（不强制重测）", async () => {
    const catalog = codexCatalog(async () => ({ mode: "chatgpt", requiresOpenaiAuth: true }));
    const context = createMinimalHttpContext(new IdleRuntime(), { agents: catalog.agents });
    contexts.push(context);
    const get = (url: string) => context.server.inject({ method: "GET", url, headers: { host: "127.0.0.1:8790" } });
    expect((await get("/api/v1/agents/codex")).json()).toMatchObject({ id: "codex", status: "ready", effectiveSource: "subscription" });
    await get("/api/v1/agents/codex");
    expect(catalog.reads()).toBe(1);
    expect((await get("/api/v1/agents/nope")).statusCode).toBe(404);
  });

  it("还原 0.11.0 遗留配置：真删了东西才通知（服务端据此作废 Codex 的检测缓存）", async () => {
    const changed: string[] = [];
    const control = (user: Record<string, JsonValue>) =>
      ({
        configRead: async () => ({ config: user, origins: {}, layers: [{ name: { type: "user", file: "/u/config.toml" }, version: "v1", config: user }] }),
        configBatchWrite: async () => ({ status: "ok" as const, version: "v2", overriddenMetadata: null }),
        modelList: async () => ({ data: [], nextCursor: null }),
      }) as unknown as ModelProviderControlPlane;
    await new ModelProviderService({ controlPlane: control({ model_provider: "suduo" }), onConfigChanged: () => changed.push("codex") }).restore({ removeModelKeys: false });
    expect(changed).toEqual(["codex"]);
    await new ModelProviderService({ controlPlane: control({ model_provider: "mine" }), onConfigChanged: () => changed.push("codex") }).restore({ removeModelKeys: false });
    expect(changed).toEqual(["codex"]);
  });
});
