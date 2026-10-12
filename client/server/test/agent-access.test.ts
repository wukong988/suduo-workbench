import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodexTransportFactory,
  JsonRpcId,
  JsonValue,
  RpcConnection,
  RpcInbound,
  RpcRequestOptions,
  ThreadRef,
} from "@suduo/client-contracts";
import { AgentAccessChecker, classifyStatus, modelListRequest } from "../src/application/agents/agent-access-check.js";
import { AgentCatalogService, claudeSource, parseClaudeAuthMethod } from "../src/application/agents/agent-catalog-service.js";
import type { AgentExec, AgentExecResult } from "../src/application/agents/agent-exec.js";
import { AgentSettingsStore } from "../src/application/agents/agent-settings-store.js";
import { LaunchAccess } from "../src/application/agents/launch-access.js";
import { httpGetStatus } from "../src/application/proxy-connectivity-service.js";
import { agentKeyRef, LocalSecretStore, maskSecret } from "../src/application/secrets/local-secret-store.js";
import { ClaudeRuntime, withLaunchEnv, type ClaudeSdk } from "../src/infrastructure/runtime/claude/claude-runtime.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { CodexRuntime, type CodexThreadAccess } from "../src/infrastructure/runtime/codex/codex-runtime.js";

/**
 * Agent 接入整合 A2：本机 Key 存储、接入设置、会话启动注入（Codex 线程级服务商、Claude 环境）、检测、生效来源。
 * 技术设计 D-T1 / D-T3 / D-T7，ADR-0018。
 */

const KEY = "sk-test-SECRET-0123456789abcd";

const dirs: string[] = [];
function tempDir(prefix = "suduo-access-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
const servers: Server[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

function stores() {
  const dir = tempDir();
  const settings = new AgentSettingsStore(join(dir, "agent-settings.json"));
  const secrets = new LocalSecretStore(join(dir, "secrets", "access.json"));
  return { dir, settings, secrets, launch: new LaunchAccess({ settings, secrets }) };
}

describe("本机 Key 存储（secrets/access.json）", () => {
  it("存取删、按 ref 分开；文件 600、目录 700，写完不留暂存文件", () => {
    const { dir, secrets } = stores();
    expect(secrets.get(agentKeyRef("codex"))).toBeNull();
    secrets.set(agentKeyRef("codex"), KEY);
    secrets.set(agentKeyRef("claude-code"), "sk-ant-other-key-9999");
    expect(secrets.get("agent:codex")).toBe(KEY);
    expect(secrets.masked("agent:claude-code")).toBe("••••9999");
    const file = join(dir, "secrets", "access.json");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(join(dir, "secrets"))).toEqual(["access.json"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ schemaVersion: 1, entries: { "agent:codex": { value: KEY } } });
    secrets.delete("agent:codex");
    expect(secrets.get("agent:codex")).toBeNull();
    expect(secrets.get("agent:claude-code")).toBe("sk-ant-other-key-9999");
  });

  it("每次都读文件：手动删掉 access.json 就回到没有 Key；文件坏了读作空，写时挪到一边不覆盖", () => {
    const { dir, secrets } = stores();
    secrets.set("agent:codex", KEY);
    rmSync(join(dir, "secrets", "access.json"));
    expect(secrets.get("agent:codex")).toBeNull();
    const logs: unknown[] = [];
    const broken = new LocalSecretStore(join(dir, "secrets", "access.json"), () => 42, (line) => logs.push(line));
    writeFileSync(join(dir, "secrets", "access.json"), "{not json");
    expect(broken.get("agent:codex")).toBeNull();
    broken.set("agent:codex", KEY);
    expect(existsSync(join(dir, "secrets", "access.json.unreadable-42"))).toBe(true);
    expect(readFileSync(join(dir, "secrets", "access.json.unreadable-42"), "utf8")).toBe("{not json");
    expect(broken.get("agent:codex")).toBe(KEY);
    // 日志只有事件名，不带内容。
    expect(JSON.stringify(logs)).not.toContain("not json");
  });

  it("掩码只露后 4 位，太短的整段遮住", () => {
    expect(maskSecret(KEY)).toBe("••••abcd");
    expect(maskSecret("12345678")).toBe("••••");
  });
});

describe("接入设置（agent-settings.json 加字段，不升版本）", () => {
  it("旧文件照读：没有新字段时是 agent、地址等为空；新字段读写，已有字段名不变", () => {
    const dir = tempDir();
    const file = join(dir, "agent-settings.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, defaultAgentId: "claude-code", agents: { codex: { enabled: false, concurrency: 3 } } }));
    const store = new AgentSettingsStore(file);
    expect(store.entry("codex")).toEqual({ enabled: false, binOverride: null, concurrency: 3, access: "agent", baseUrl: null, model: null, contextWindow: null });
    store.update({ agents: [{ id: "codex", access: "suduo_key", baseUrl: "https://llm.example.com/v1", model: "gpt-x", contextWindow: 200_000 }] });
    const saved = JSON.parse(readFileSync(file, "utf8")) as { schemaVersion: number; defaultAgentId: string; agents: Record<string, Record<string, unknown>> };
    expect(saved.schemaVersion).toBe(1);
    expect(saved.defaultAgentId).toBe("claude-code");
    expect(saved.agents["codex"]).toEqual({ enabled: false, concurrency: 3, access: "suduo_key", baseUrl: "https://llm.example.com/v1", model: "gpt-x", contextWindow: 200_000 });
    expect(new AgentSettingsStore(file).entry("codex")).toMatchObject({ access: "suduo_key", model: "gpt-x" });
  });

  it("设置接口：Key 只回掩码，存的设置文件里没有 Key；改接入、换 Key 都让这家的检测缓存作废", async () => {
    const { dir, settings, secrets } = stores();
    let checks = 0;
    const agents = new AgentCatalogService({
      store: settings,
      secrets,
      codexBin: "/bundled/codex",
      exec: (async () => {
        checks += 1;
        return { exitCode: 0, stdout: "codex-cli 0.159.2", stderr: "", timedOut: false, spawnError: null };
      }) as unknown as AgentExec,
    });
    await agents.agentStatus("codex");
    await agents.agentStatus("codex");
    expect(checks).toBe(1);
    agents.updateSettings({ agents: [{ id: "codex", access: "suduo_key", baseUrl: " https://llm.example.com/v1 ", model: "", contextWindow: null }] });
    await agents.agentStatus("codex");
    expect(checks).toBe(2);
    const after = agents.setKey("codex", `  ${KEY}  `);
    expect(after.agents.find((agent) => agent.id === "codex")).toMatchObject({
      access: "suduo_key",
      baseUrl: "https://llm.example.com/v1",
      keyMasked: "••••abcd",
      model: null,
      contextWindow: null,
    });
    expect(JSON.stringify(after)).not.toContain(KEY);
    expect(readFileSync(join(dir, "agent-settings.json"), "utf8")).not.toContain(KEY);
    expect(secrets.get("agent:codex")).toBe(KEY);
    expect((await agents.agentStatus("codex")).effectiveSource).toBe("suduo_key");
    expect(checks).toBe(3);
    expect(agents.deleteKey("codex").agents.find((agent) => agent.id === "codex")?.keyMasked).toBeNull();
    expect(() => agents.setKey("codex", "with space key 123")).toThrow();
    expect(() => agents.setKey("codex", "line\nbreak-0123456")).toThrow();
  });
});

const execResult = (stdout: string): AgentExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, spawnError: null });

describe("生效来源（只展示）", () => {
  const catalog = (options: { authMethod?: string; codexMode?: "chatgpt" | "apiKey" | "other" | "none"; suduo?: string }) => {
    const { settings, secrets } = stores();
    if (options.suduo !== undefined) {
      settings.update({ agents: [{ id: options.suduo, access: "suduo_key" }] });
      secrets.set(agentKeyRef(options.suduo), KEY);
    }
    const calls: string[] = [];
    const agents = new AgentCatalogService({
      store: settings,
      secrets,
      codexBin: "/bundled/codex",
      resolve: (names) => (names.includes("claude") ? "/bin/claude" : null),
      exec: (async (file: string, args: readonly string[]) => {
        calls.push([file, ...args].join(" "));
        if (args[0] === "--version") return execResult("2.1.284 (Claude Code)");
        return execResult(JSON.stringify({ loggedIn: true, authMethod: options.authMethod ?? "claude.ai" }));
      }) as unknown as AgentExec,
      ...(options.codexMode === undefined ? {} : { codexAccountMode: async () => options.codexMode! }),
    });
    return { agents, calls };
  };

  it("Claude 按 claude auth status 的 authMethod；选了 SuDuo 保管的 Key 且 Key 在时直接就绪、不看 Claude 自己的登录", async () => {
    expect((await catalog({ authMethod: "claude.ai" }).agents.agentStatus("claude-code")).effectiveSource).toBe("subscription");
    expect((await catalog({ authMethod: "api_key" }).agents.agentStatus("claude-code")).effectiveSource).toBe("agent_key");
    expect((await catalog({ authMethod: "something_new" }).agents.agentStatus("claude-code")).effectiveSource).toBe("unknown");
    const suduo = catalog({ suduo: "claude-code" });
    const dto = await suduo.agents.agentStatus("claude-code");
    expect(dto).toMatchObject({ status: "ready", effectiveSource: "suduo_key" });
    expect(suduo.calls.some((call) => call.includes("auth status"))).toBe(false);
  });

  it("Codex 按 account/read：ChatGPT = 订阅，API Key = Codex 自己的 Key；读不到为 unknown；SuDuo 保管的 Key 优先", async () => {
    expect((await catalog({ codexMode: "chatgpt" }).agents.agentStatus("codex")).effectiveSource).toBe("subscription");
    expect((await catalog({ codexMode: "apiKey" }).agents.agentStatus("codex")).effectiveSource).toBe("agent_key");
    expect((await catalog({ codexMode: "none" }).agents.agentStatus("codex")).effectiveSource).toBe("unknown");
    expect((await catalog({}).agents.agentStatus("codex")).effectiveSource).toBe("unknown");
    expect((await catalog({ codexMode: "chatgpt", suduo: "codex" }).agents.agentStatus("codex")).effectiveSource).toBe("suduo_key");
  });

  it("选了 SuDuo 保管的 Key 却没有 Key：不算 suduo_key（会话用 Agent 自己的登录）", async () => {
    const { settings, secrets, launch } = stores();
    settings.update({ agents: [{ id: "codex", access: "suduo_key" }] });
    const agents = new AgentCatalogService({ store: settings, secrets, codexBin: "/c", exec: (async () => execResult("0.159.2")) as unknown as AgentExec });
    expect((await agents.agentStatus("codex")).effectiveSource).toBe("unknown");
    expect(launch.codexAccess()).toBeNull();
  });

  it("authMethod 解析与映射", () => {
    expect(parseClaudeAuthMethod('{"loggedIn":true,"authMethod":"oauth_token","email":"x@y"}')).toBe("oauth_token");
    expect(parseClaudeAuthMethod("not json")).toBeNull();
    expect(claudeSource("oauth_token")).toBe("subscription");
    expect(claudeSource("api_key_helper")).toBe("agent_key");
    expect(claudeSource("third_party")).toBe("agent_key");
    expect(claudeSource(null)).toBe("unknown");
  });
});

describe("启动注入（launch-access.ts）", () => {
  it("Codex：suduo_key 时线程级服务商 + 令牌在配置里；没填地址用 OpenAI 官方；模型名与上下文窗口另给", () => {
    const { settings, secrets, launch } = stores();
    expect(launch.codexAccess()).toBeNull();
    settings.update({ agents: [{ id: "codex", access: "suduo_key" }] });
    expect(launch.codexAccess()).toBeNull();
    secrets.set("agent:codex", KEY);
    expect(launch.codexAccess()).toEqual({
      modelProvider: "suduo_key",
      config: {
        "model_providers.suduo_key": { name: "SuDuo", base_url: "https://api.openai.com/v1", wire_api: "responses", experimental_bearer_token: KEY },
      },
    });
    settings.update({ agents: [{ id: "codex", baseUrl: "https://llm.example.com/v1", model: "gpt-x", contextWindow: 200_000 }] });
    expect(launch.codexAccess()).toEqual({
      modelProvider: "suduo_key",
      model: "gpt-x",
      config: {
        "model_providers.suduo_key": { name: "SuDuo", base_url: "https://llm.example.com/v1", wire_api: "responses", experimental_bearer_token: KEY },
        model_context_window: 200_000,
      },
    });
    settings.update({ agents: [{ id: "codex", access: "agent" }] });
    expect(launch.codexAccess()).toBeNull();
  });

  it("Claude：填了地址 = 网关（BASE_URL + AUTH_TOKEN，删 API_KEY）；没填 = 官方 API Key（删另外两个）", () => {
    const { settings, secrets, launch } = stores();
    settings.update({ agents: [{ id: "claude-code", access: "suduo_key" }] });
    secrets.set("agent:claude-code", KEY);
    expect(launch.claudeAccessEnv()).toEqual({ set: { ANTHROPIC_API_KEY: KEY }, unset: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] });
    settings.update({ agents: [{ id: "claude-code", baseUrl: "https://gw.example.com" }] });
    expect(launch.claudeAccessEnv()).toEqual({
      set: { ANTHROPIC_BASE_URL: "https://gw.example.com", ANTHROPIC_AUTH_TOKEN: KEY },
      unset: ["ANTHROPIC_API_KEY"],
    });
    const inherited = { PATH: "/bin", ANTHROPIC_API_KEY: "user-own", ANTHROPIC_AUTH_TOKEN: "x", ANTHROPIC_BASE_URL: "https://old" };
    expect(withLaunchEnv(inherited, { set: { ANTHROPIC_API_KEY: KEY }, unset: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] })).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: KEY });
    expect(withLaunchEnv(inherited, null)).toBe(inherited);
  });
});

/** 只回 Codex 线程与回合的假连接。 */
class FakeCodexConnection implements RpcConnection {
  readonly connectionId = "fake-connection";
  readonly transportKind = "stdio" as const;
  readonly requests: Array<{ method: string; params: Record<string, JsonValue> }> = [];

  async request(method: string, params: JsonValue | undefined, options: RpcRequestOptions): Promise<JsonValue> {
    void options;
    this.requests.push({ method, params: (params ?? {}) as Record<string, JsonValue> });
    if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread-1" }, model: "gpt-x", reasoningEffort: null };
    if (method === "turn/start") return { turn: { id: `turn-${String(this.requests.length)}` } };
    if (method === "config/read") return { config: { model: "global-model" }, origins: {}, layers: [] };
    if (method === "model/list") return { data: [], nextCursor: null };
    return {};
  }
  async respond(id: JsonRpcId, result: JsonValue): Promise<void> {
    void id;
    void result;
  }
  async respondError(): Promise<void> {}
  async notify(): Promise<void> {}
  async *messages(): AsyncIterable<RpcInbound> {
    yield* [];
  }
  async close(): Promise<void> {}
  of(method: string) {
    return this.requests.filter((request) => request.method === method);
  }
}

function codex(access: () => CodexThreadAccess | null) {
  const connection = new FakeCodexConnection();
  const transport: CodexTransportFactory = { kind: "stdio", connect: async () => connection };
  return { connection, runtime: new CodexRuntime({ transport, codexBin: "fake-codex", access }) };
}

const codexTurn = (threadRef: ThreadRef, model: string | null | undefined = undefined) => ({
  sessionId: "s-1",
  threadRef,
  clientTurnId: "c",
  input: [{ type: "text" as const, text: "hi" }],
  projectRoot: "/repo",
  workspaceRoots: ["/repo"],
  approvalMode: "ask" as const,
  ...(model === undefined ? {} : { model }),
});

describe("Codex 线程参数", () => {
  it("用 Codex 自己的：thread/start 不带服务商与配置覆盖", async () => {
    const { connection, runtime } = codex(() => null);
    await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" });
    const params = connection.of("thread/start")[0]!.params;
    expect(params).not.toHaveProperty("modelProvider");
    expect(params).not.toHaveProperty("model");
    expect(params).not.toHaveProperty("config");
  });

  it("用 SuDuo 保管的 Key：建线程带 modelProvider / config（令牌）/ model；日志里没有 Key", async () => {
    const { settings, secrets, launch } = stores();
    settings.update({ agents: [{ id: "codex", access: "suduo_key", baseUrl: "https://llm.example.com/v1", model: "gpt-x" }] });
    secrets.set("agent:codex", KEY);
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    const { connection, runtime } = codex(() => launch.codexAccess());
    await runtime.startThread({
      mode: "create",
      sessionId: "s-1",
      projectRoot: "/repo",
      workspaceRoots: ["/repo"],
      approvalMode: "ask",
      toolServer: { url: "http://127.0.0.1:8787/mcp", token: "tok", toolTimeoutSec: 600 },
    });
    const params = connection.of("thread/start")[0]!.params;
    expect(params).toMatchObject({
      modelProvider: "suduo_key",
      model: "gpt-x",
      config: {
        "model_providers.suduo_key": { base_url: "https://llm.example.com/v1", wire_api: "responses", experimental_bearer_token: KEY },
        mcp_servers: { suduo: { url: "http://127.0.0.1:8787/mcp" } },
      },
    });
    expect(lines.some((line) => line.includes("launch.assembled"))).toBe(true);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("接入改了：下一个回合前先卸载再续接，用上新的令牌；没改不续接", async () => {
    let access: CodexThreadAccess | null = null;
    const { connection, runtime } = codex(() => access);
    const started = await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" });
    const threadRef = started.primaryThread.threadRef;
    await runtime.startTurn(codexTurn(threadRef));
    expect(connection.of("thread/resume")).toHaveLength(0);
    access = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } } };
    await runtime.startTurn(codexTurn(threadRef));
    const methods = connection.requests.map((request) => request.method);
    expect(methods.indexOf("thread/unsubscribe")).toBeGreaterThan(-1);
    expect(methods.indexOf("thread/unsubscribe")).toBeLessThan(methods.indexOf("thread/resume"));
    expect(connection.of("thread/resume")[0]!.params).toMatchObject({
      modelProvider: "suduo_key",
      config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } },
    });
    await runtime.startTurn(codexTurn(threadRef));
    expect(connection.of("thread/resume")).toHaveLength(1);
    // 换回 Codex 自己的：再续接一次，不再带服务商。
    access = null;
    await runtime.startTurn(codexTurn(threadRef));
    expect(connection.of("thread/resume")).toHaveLength(2);
    expect(connection.of("thread/resume")[1]!.params).not.toHaveProperty("modelProvider");
  });

  it("用 SuDuo 保管的 Key 且设了模型名：会话改回「跟随默认」时回到这个模型名，而不是 Codex 配置里的全局默认", async () => {
    const access: CodexThreadAccess = { modelProvider: "suduo_key", config: {}, model: "gpt-x" };
    const { connection, runtime } = codex(() => access);
    const started = await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" });
    const threadRef = started.primaryThread.threadRef;
    await runtime.startTurn(codexTurn(threadRef, "gpt-other"));
    await runtime.startTurn(codexTurn(threadRef, null));
    expect(connection.of("turn/start").map((request) => request.params["model"])).toEqual(["gpt-other", "gpt-x"]);
  });
});

class FakeClaudeQuery {
  readonly received: SDKUserMessage[] = [];
  private readonly queue: unknown[] = [];
  private wake: (() => void) | null = null;
  closed = false;
  constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => {
      for await (const message of prompt) this.received.push(message);
    })();
  }
  emit(value: unknown): void {
    this.queue.push(value);
    this.wake?.();
  }
  async *iterate(): AsyncGenerator<unknown> {
    for (;;) {
      const next = this.queue.shift();
      if (next === undefined) {
        if (this.closed) return;
        await new Promise<void>((resolve) => (this.wake = resolve));
        continue;
      }
      yield next;
    }
  }
  asQuery(): Query {
    return Object.assign(this.iterate(), {
      interrupt: async () => undefined,
      setPermissionMode: async () => undefined,
      setModel: async () => undefined,
      applyFlagSettings: async () => undefined,
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
      close: () => {
        this.closed = true;
        this.wake?.();
      },
    }) as unknown as Query;
  }
}

const RESULT = { type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 1, output_tokens: 1 } };

describe("Claude 查询环境", () => {
  const setup = (access: () => { set: Record<string, string>; unset: string[] } | null) => {
    const queries: FakeClaudeQuery[] = [];
    const sdk: ClaudeSdk = {
      query: ({ prompt, options }) => {
        const fake = new FakeClaudeQuery(options, prompt);
        queries.push(fake);
        return fake.asQuery();
      },
      sessionExists: async () => queries.length > 0,
    };
    const runtime = new ClaudeRuntime({
      resolveExecutable: () => "/usr/local/bin/claude",
      env: () => ({ PATH: "/bin", ANTHROPIC_API_KEY: "user-own-key", ANTHROPIC_BASE_URL: "https://user.example" }),
      access,
      sdk,
    });
    return { runtime, queries };
  };
  const turn = (threadRef: ThreadRef, approvalMode: "ask" | "readonly" = "ask") => ({
    sessionId: "s-1",
    threadRef,
    clientTurnId: "c",
    input: [{ type: "text" as const, text: "hi" }],
    projectRoot: "/repo",
    workspaceRoots: ["/repo"],
    approvalMode,
  });

  it("用 Claude 自己的：环境照继承；SuDuo 保管的 Key（没填地址）：ANTHROPIC_API_KEY 换成它、删掉另外两个", async () => {
    const own = setup(() => null);
    const ownThread = (await own.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
    await own.runtime.startTurn(turn(ownThread));
    await vi.waitFor(() => expect(own.queries).toHaveLength(1));
    expect(own.queries[0]!.options.env).toMatchObject({ ANTHROPIC_API_KEY: "user-own-key", ANTHROPIC_BASE_URL: "https://user.example" });

    const suduo = setup(() => ({ set: { ANTHROPIC_API_KEY: KEY }, unset: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] }));
    const threadRef = (await suduo.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "readonly" })).primaryThread.threadRef;
    await suduo.runtime.startTurn(turn(threadRef, "readonly"));
    await vi.waitFor(() => expect(suduo.queries).toHaveLength(1));
    const env = suduo.queries[0]!.options.env!;
    expect(env["ANTHROPIC_API_KEY"]).toBe(KEY);
    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    // 只读档同样注入，只读参数不变（R11）。
    expect(env["ENABLE_CLAUDEAI_MCP_SERVERS"]).toBe("false");
    expect(suduo.queries[0]!.options.settingSources).toEqual(["user"]);
  });

  it("填了地址：BASE_URL + AUTH_TOKEN、删 API_KEY；接入改了，下一个回合重启查询（续接）用上新的", async () => {
    let access: { set: Record<string, string>; unset: string[] } | null = {
      set: { ANTHROPIC_BASE_URL: "https://gw.example.com", ANTHROPIC_AUTH_TOKEN: KEY },
      unset: ["ANTHROPIC_API_KEY"],
    };
    const context = setup(() => access);
    const threadRef = (await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
    await context.runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    expect(context.queries[0]!.options.env).toMatchObject({ ANTHROPIC_BASE_URL: "https://gw.example.com", ANTHROPIC_AUTH_TOKEN: KEY });
    expect(context.queries[0]!.options.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    context.queries[0]!.emit(RESULT);
    // 没改：同一条查询接着用。
    await context.runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(context.queries[0]!.received).toHaveLength(2));
    context.queries[0]!.emit(RESULT);
    access = null;
    await context.runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    expect(context.queries[0]!.closed).toBe(true);
    expect(context.queries[1]!.options).toMatchObject({ resume: threadRef.threadId });
    expect(context.queries[1]!.options.env).toMatchObject({ ANTHROPIC_API_KEY: "user-own-key", ANTHROPIC_BASE_URL: "https://user.example" });
  });
});

/** 本机假模型服务：记下请求的路径与头，按路径回状态码。 */
async function fakeGateway(status: number): Promise<{ base: string; seen: Array<{ url: string; headers: IncomingHttpHeaders }> }> {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    response.writeHead(status, { "content-type": "application/json" });
    response.end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
}

const NO_PROXY = { httpProxy: "", httpsProxy: "", allProxy: "", noProxy: "" };

describe("检测（拉模型列表，不发对话请求）", () => {
  const checker = (agentId: string, entry: { access: "agent" | "suduo_key"; baseUrl: string | null }, key: string | null) => {
    const status = vi.fn(async () => ({ id: agentId, status: "ready" }) as never);
    const recheck = vi.fn(async () => ({ id: agentId, status: "auth_required" }) as never);
    return {
      status,
      recheck,
      check: new AgentAccessChecker({
        entry: () => ({ enabled: true, binOverride: null, concurrency: null, model: null, contextWindow: null, ...entry }),
        key: () => key,
        status,
        recheck,
        get: (target, headers) => httpGetStatus(target, headers, NO_PROXY),
      }),
    };
  };

  it("Codex：GET {地址}/models 带 Bearer；200 = ok，401 / 403 = unauthorized，其他 = error", async () => {
    for (const [code, result] of [[200, "ok"], [401, "unauthorized"], [403, "unauthorized"], [500, "error"]] as const) {
      const gateway = await fakeGateway(code);
      const outcome = await checker("codex", { access: "suduo_key", baseUrl: `${gateway.base}/v1` }, KEY).check.check("codex");
      expect(outcome).toMatchObject({ access: "suduo_key", result, statusCode: code, targetOrigin: gateway.base, usingProxy: false });
      expect(gateway.seen[0]).toMatchObject({ url: "/v1/models", headers: { authorization: `Bearer ${KEY}` } });
      expect(JSON.stringify(outcome)).not.toContain(KEY);
    }
  });

  it("Claude：填了地址 GET {地址}/v1/models 带 Bearer；没填地址走官方、用 x-api-key 与版本头", async () => {
    const gateway = await fakeGateway(200);
    const outcome = await checker("claude-code", { access: "suduo_key", baseUrl: `${gateway.base}/anthropic/` }, KEY).check.check("claude-code");
    expect(outcome.result).toBe("ok");
    expect(gateway.seen[0]).toMatchObject({ url: "/anthropic/v1/models", headers: { authorization: `Bearer ${KEY}`, "anthropic-version": "2023-06-01" } });
    expect(modelListRequest("claude-code", null, KEY)).toEqual({
      url: new URL("https://api.anthropic.com/v1/models"),
      headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01" },
    });
    expect(modelListRequest("codex", null, KEY)?.url.toString()).toBe("https://api.openai.com/v1/models");
  });

  it("连不上 = unreachable（带网络错误码）；没填 Key = no_key；用 Agent 自己的 = 重新检测", async () => {
    const gateway = await fakeGateway(200);
    const closed = servers.pop()!;
    await new Promise((resolve) => closed.close(resolve));
    const unreachable = await checker("codex", { access: "suduo_key", baseUrl: gateway.base }, KEY).check.check("codex");
    expect(unreachable).toMatchObject({ result: "unreachable", statusCode: null, networkCode: "ECONNREFUSED" });
    expect((await checker("codex", { access: "suduo_key", baseUrl: null }, null).check.check("codex")).result).toBe("no_key");
    const own = checker("claude-code", { access: "agent", baseUrl: null }, KEY);
    const outcome = await own.check.check("claude-code");
    expect(outcome).toMatchObject({ access: "agent", result: null, agent: { status: "auth_required" } });
    expect(own.recheck).toHaveBeenCalledTimes(1);
  });

  it("状态码归类", () => {
    expect([200, 401, 403, 404, 429, 502].map(classifyStatus)).toEqual(["ok", "unauthorized", "unauthorized", "error", "error", "error"]);
  });
});

describe("Key 与接入的接口（HTTP，经 createSuDuoApplication 装配）", () => {
  it("PUT / DELETE key 只回掩码；改接入方式；检测没填 Key 报 no_key；不支持的 Agent 报 400；Key 落在 secretsFile", async () => {
    const root = tempDir("suduo-access-app-");
    const transport: CodexTransportFactory = {
      kind: "stdio",
      connect: async () => {
        throw new Error("Codex is not used in this test");
      },
    };
    const application = createSuDuoApplication({
      databasePath: join(root, "suduo.sqlite"),
      settingsFile: join(root, "settings.json"),
      secretsFile: join(root, "secrets", "access.json"),
      codexHome: join(root, "codex-home"),
      codexBin: join(root, "no-such-codex"),
      runtimeTransport: transport,
      webRoot: root,
      prewarmAgents: false,
    });
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };
    const call = (method: "PUT" | "DELETE" | "POST", url: string, body?: unknown) =>
      application.server.inject({
        method,
        url,
        headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    try {
      const switched = await call("PUT", "/api/v1/settings/agents", {
        agents: [
          { id: "claude-code", access: "suduo_key", baseUrl: "https://gw.example.com" },
          { id: "codex", access: "suduo_key" },
        ],
      });
      expect(switched.statusCode).toBe(200);
      // 用 Codex 测检测：捆绑路径不存在，检测不会去跑本机真的 CLI。
      expect((await call("POST", "/api/v1/settings/agents/codex/check", {})).json()).toMatchObject({ access: "suduo_key", result: "no_key" });
      const saved = await call("PUT", "/api/v1/settings/agents/claude-code/key", { key: KEY });
      expect(saved.statusCode).toBe(200);
      expect(saved.body).not.toContain(KEY);
      expect((saved.json() as { agents: Array<{ id: string; keyMasked: string | null; access: string }> }).agents.find((agent) => agent.id === "claude-code")).toMatchObject({
        access: "suduo_key",
        keyMasked: "••••abcd",
      });
      expect(readFileSync(join(root, "secrets", "access.json"), "utf8")).toContain(KEY);
      const listed = await application.server.inject({ method: "GET", url: "/api/v1/settings/agents", headers: { host: headers.host } });
      expect(listed.body).not.toContain(KEY);
      expect((await call("PUT", "/api/v1/settings/agents/gemini/key", { key: KEY })).statusCode).toBe(400);
      const removed = await call("DELETE", "/api/v1/settings/agents/claude-code/key");
      expect((removed.json() as { agents: Array<{ id: string; keyMasked: string | null }> }).agents.find((agent) => agent.id === "claude-code")?.keyMasked).toBeNull();
    } finally {
      await application.close();
    }
  });
});
