import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
import { claudeAbsolutePathRule, claudePermissionOptions } from "../src/infrastructure/runtime/claude/claude-permissions.js";
import { ClaudeRuntime, type ClaudeLaunch, type ClaudeSdk } from "../src/infrastructure/runtime/claude/claude-runtime.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { CodexRuntime, type CodexThreadAccess } from "../src/infrastructure/runtime/codex/codex-runtime.js";
import { localAuthHeader } from "./helpers/local-auth.js";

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
  return { dir, settings, secrets, launch: new LaunchAccess({ settings, secrets, secretsDir: join(dir, "secrets") }) };
}

describe("本机 Key 存储（secrets/access.json）", () => {
  it("存取删、按 ref 分开；文件 600、目录 700，写完不留暂存文件", () => {
    const { dir, secrets } = stores();
    expect(secrets.get(agentKeyRef("codex"))).toBeNull();
    secrets.set(agentKeyRef("codex"), KEY);
    secrets.set(agentKeyRef("claude-code"), "sk-ant-other-key-9999");
    expect(secrets.get("agent:codex")).toBe(KEY);
    expect(maskSecret(secrets.get("agent:claude-code") ?? "")).toBe("••••9999");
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

  it("崩溃留下的暂存文件：启动时与写之前清掉自己的（access / claude-launch），别的文件不碰", () => {
    const dir = tempDir();
    const secretsDir = join(dir, "secrets");
    mkdirSync(secretsDir, { recursive: true });
    const stale = [
      "access.json.0b1c2d3e-0000-4000-8000-000000000001.tmp",
      "claude-launch-0123456789ab-readonly.json.0b1c2d3e-0000-4000-8000-000000000002.tmp",
    ];
    for (const name of [...stale, "requirements-auth-secret", "notes.tmp"]) writeFileSync(join(secretsDir, name), "x");
    const secrets = new LocalSecretStore(join(secretsDir, "access.json"));
    expect(readdirSync(secretsDir).sort()).toEqual(["notes.tmp", "requirements-auth-secret"]);
    writeFileSync(join(secretsDir, stale[1]!), "x");
    secrets.set("agent:codex", KEY);
    expect(readdirSync(secretsDir).sort()).toEqual(["access.json", "notes.tmp", "requirements-auth-secret"]);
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
    expect(store.entry("codex")).toEqual({ enabled: false, binOverride: null, access: "agent", baseUrl: null, model: null, contextWindow: null, autoUpgrade: false });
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
      ...(options.codexMode === undefined ? {} : { codexAccount: async () => ({ mode: options.codexMode!, requiresOpenaiAuth: true }) }),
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

  it("Claude：Key 进 flag 层设置文件（600，按接入指纹命名），压过用户设置的 env；填了地址 = 网关、没填 = 官方地址 + 官方 Key；另一组、自定义请求头与换服务商的开关设空串", () => {
    const { dir, settings, secrets, launch } = stores();
    expect(launch.claudeLaunch(false)).toBeNull();
    settings.update({ agents: [{ id: "claude-code", access: "suduo_key" }] });
    secrets.set("agent:claude-code", KEY);
    const blanks = {
      ANTHROPIC_CUSTOM_HEADERS: "",
      CLAUDE_CODE_USE_BEDROCK: "",
      CLAUDE_CODE_USE_VERTEX: "",
      CLAUDE_CODE_USE_FOUNDRY: "",
      CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
      CLAUDE_CODE_USE_MANTLE: "",
      CLAUDE_CODE_USE_GATEWAY: "",
    };
    expect(launch.claudeLaunchEnv()).toEqual({ ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: "", ...blanks });
    // 不设子进程环境清洗：它会把权限档位强制成 default（复核实测）。
    expect(launch.claudeLaunchEnv()).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
    const normal = launch.claudeLaunch(false)!;
    expect(normal.settingsPath).toMatch(/[\\/]secrets[\\/]claude-launch-[0-9a-f]{12}\.json$/);
    expect(JSON.parse(readFileSync(normal.settingsPath, "utf8"))).toEqual({ env: launch.claudeLaunchEnv() });
    if (process.platform !== "win32") expect(statSync(normal.settingsPath).mode & 0o777).toBe(0o600);
    // 只读档另一份文件（同一个指纹），多关 hooks（S0）；两份并存。
    const readonly = launch.claudeLaunch(true)!;
    expect(readonly.settingsPath).toBe(normal.settingsPath.replace(/\.json$/, "-readonly.json"));
    expect(JSON.parse(readFileSync(readonly.settingsPath, "utf8"))).toEqual({ env: launch.claudeLaunchEnv(), disableAllHooks: true });
    expect(readonly.fingerprint).toBe(normal.fingerprint);
    expect(existsSync(normal.settingsPath)).toBe(true);
    // 自动档的沙箱配置（ADR-0031）写进这份文件——SDK 不允许设置文件路径与 sandbox 选项并用；配置不同是不同的文件，三份并存。
    const sandboxed = launch.claudeLaunch(false, { enabled: true, filesystem: { denyRead: ["/x"] } })!;
    expect(sandboxed.settingsPath).toMatch(/claude-launch-[0-9a-f]{12}-sandbox-[0-9a-f]{12}\.json$/);
    expect(JSON.parse(readFileSync(sandboxed.settingsPath, "utf8"))).toEqual({ env: launch.claudeLaunchEnv(), sandbox: { enabled: true, filesystem: { denyRead: ["/x"] } } });
    expect(sandboxed.fingerprint).toBe(normal.fingerprint);
    if (process.platform !== "win32") expect(statSync(sandboxed.settingsPath).mode & 0o777).toBe(0o600);
    expect(existsSync(normal.settingsPath) && existsSync(readonly.settingsPath)).toBe(true);

    settings.update({ agents: [{ id: "claude-code", baseUrl: "https://gw.example.com" }] });
    expect(launch.claudeLaunchEnv()).toEqual({ ANTHROPIC_BASE_URL: "https://gw.example.com", ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_API_KEY: "", ...blanks });
    // 接入变了：新接入的文件是另一个名字，写好后才清掉旧的（设置监听只清旧的，不碰新的）。
    const changed = launch.claudeLaunch(false)!;
    expect(changed.settingsPath).not.toBe(normal.settingsPath);
    expect(changed.fingerprint).not.toBe(normal.fingerprint);
    expect(existsSync(normal.settingsPath)).toBe(false);
    expect(existsSync(readonly.settingsPath)).toBe(false);
    expect(existsSync(sandboxed.settingsPath)).toBe(false);
    launch.syncClaudeLaunchFiles();
    expect(existsSync(changed.settingsPath)).toBe(true);
    // 切回 Claude 自己的：全清。
    settings.update({ agents: [{ id: "claude-code", access: "agent" }] });
    launch.syncClaudeLaunchFiles();
    expect(readdirSync(join(dir, "secrets")).filter((name) => name.startsWith("claude-launch"))).toEqual([]);
    expect(launch.claudeLaunch(false)).toBeNull();
  });

  it("删了 Key：设置监听里删掉 Claude 的启动设置文件", () => {
    const { dir, settings, secrets, launch } = stores();
    settings.update({ agents: [{ id: "claude-code", access: "suduo_key" }] });
    const agents = new AgentCatalogService({ store: settings, secrets, codexBin: "/c" });
    agents.onSettingsChanged(() => launch.syncClaudeLaunchFiles());
    agents.setKey("claude-code", KEY);
    expect(launch.claudeLaunch(false)).not.toBeNull();
    agents.deleteKey("claude-code");
    expect(readdirSync(join(dir, "secrets")).filter((name) => name.startsWith("claude-launch"))).toEqual([]);
  });
});

/** 只回 Codex 线程与回合的假连接。 */
class FakeCodexConnection implements RpcConnection {
  readonly connectionId = "fake-connection";
  readonly transportKind = "stdio" as const;
  readonly requests: Array<{ method: string; params: Record<string, JsonValue> }> = [];
  /** config/read 回的生效配置；null = 读失败。 */
  config: Record<string, JsonValue> | null = { model: "global-model" };
  /** config/read 先失败这么多次。 */
  configFailures = 0;

  async request(method: string, params: JsonValue | undefined, options: RpcRequestOptions): Promise<JsonValue> {
    void options;
    this.requests.push({ method, params: (params ?? {}) as Record<string, JsonValue> });
    if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread-1" }, model: "gpt-x", reasoningEffort: null };
    if (method === "turn/start") return { turn: { id: `turn-${String(this.requests.length)}` } };
    if (method === "config/read") {
      if (this.configFailures > 0) {
        this.configFailures -= 1;
        throw new Error("config/read timed out");
      }
      if (this.config === null) throw new Error("config/read timed out");
      return { config: this.config, origins: {}, layers: [] };
    }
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

/** 换 app-server 的测试用：每次连接一个新的，有自己的 id；消息流在关掉时报错结束（与真的 stdio 连接一样）。 */
class SwapFakeConnection implements RpcConnection {
  readonly transportKind = "stdio" as const;
  readonly requests: Array<{ method: string; params: Record<string, JsonValue> }> = [];
  private readonly inbound: RpcInbound[] = [];
  private wake: (() => void) | null = null;
  private nextThread = 0;
  private nextTurn = 0;
  /** turn/start 回包里的回合状态（不设 = 不带 status，按进行中算）。 */
  turnStatus: string | undefined = undefined;
  closed = false;
  constructor(readonly connectionId: string) {}
  async request(method: string, params: JsonValue | undefined, options: RpcRequestOptions): Promise<JsonValue> {
    void options;
    const body = (params ?? {}) as Record<string, JsonValue>;
    this.requests.push({ method, params: body });
    if (method === "thread/start") return { thread: { id: `thread-${String((this.nextThread += 1))}` }, model: "gpt-x", reasoningEffort: null };
    if (method === "thread/resume") return { thread: { id: String(body["threadId"]) }, model: "gpt-x", reasoningEffort: null };
    if (method === "turn/start") {
      const id = `${this.connectionId}-turn-${String((this.nextTurn += 1))}`;
      return { turn: this.turnStatus === undefined ? { id } : { id, status: this.turnStatus } };
    }
    if (method === "config/read") return { config: {}, origins: {}, layers: [] };
    if (method === "model/list") return { data: [], nextCursor: null };
    return {};
  }
  push(message: RpcInbound): void {
    this.inbound.push(message);
    this.wake?.();
  }
  async respond(): Promise<void> {}
  async respondError(): Promise<void> {}
  async notify(): Promise<void> {}
  async *messages(): AsyncIterable<RpcInbound> {
    for (;;) {
      const next = this.inbound.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) throw new Error("Codex RPC connection is closed");
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    this.wake?.();
  }
  of(method: string) {
    return this.requests.filter((request) => request.method === method);
  }
}

function swapCodex(access: () => CodexThreadAccess | null) {
  const connections: SwapFakeConnection[] = [];
  const transport: CodexTransportFactory = {
    kind: "stdio",
    connect: async () => {
      const connection = new SwapFakeConnection(`conn-${String(connections.length + 1)}`);
      connections.push(connection);
      return connection;
    },
  };
  const runtime = new CodexRuntime({ transport, codexBin: "fake-codex", access });
  const abort = new AbortController();
  const events: Array<{ type: string; payload: JsonValue }> = [];
  void (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push({ type: event.type, payload: event.payload });
  })();
  return { connections, runtime, events, abort };
}

const turnCompleted = (threadId: string, turnId: string): RpcInbound => ({
  kind: "notification",
  method: "turn/completed",
  params: { threadId, turn: { id: turnId, status: "completed", error: null } },
});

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

  it("接入改了、没有回合在跑：发消息时换 app-server，这个线程带新令牌续接再开（没经监督器时开回合自己续接）；订阅接着读新连接，不发错误", async () => {
    let access: CodexThreadAccess | null = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "old-key-0001" } } };
    const { connections, runtime, events, abort } = swapCodex(() => access);
    try {
      const threadRef = (await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
      const first = await runtime.startTurn(codexTurn(threadRef));
      connections[0]!.push(turnCompleted(threadRef.threadId, first.turnRef.turnId));
      await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true));
      access = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } } };
      await runtime.prepareTurn();
      await runtime.startTurn(codexTurn(threadRef));
      expect(connections).toHaveLength(2);
      expect(connections[0]!.closed).toBe(true);
      const second = connections[1]!;
      expect(second.requests.map((request) => request.method).filter((method) => method.startsWith("thread/") || method === "turn/start")).toEqual([
        "thread/resume",
        "turn/start",
      ]);
      expect(second.of("thread/resume")[0]!.params).toMatchObject({
        modelProvider: "suduo_key",
        config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } },
      });
      // 订阅没断：新连接上的通知照常收到；没有「codex access changed」之类的错误事件。
      second.push(turnCompleted(threadRef.threadId, "conn-2-turn-1"));
      await vi.waitFor(() => expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(2));
      expect(events.some((event) => event.type === "runtime.error" || event.type === "runtime.recovery-required")).toBe(false);
      // 切回 Codex 自己的：再换一次，续接显式传配置里的服务商（没写为 openai），不带旧令牌。
      second.push(turnCompleted(threadRef.threadId, "conn-2-turn-1"));
      access = null;
      await runtime.prepareTurn();
      await runtime.startTurn(codexTurn(threadRef));
      expect(connections).toHaveLength(3);
      const resume = connections[2]!.of("thread/resume")[0]!.params;
      expect(resume["modelProvider"]).toBe("openai");
      expect(JSON.stringify(resume)).not.toContain("-key-");
    } finally {
      abort.abort();
    }
  });

  it("接入改了：发消息时 prepareTurn 就换 app-server，换下来的线程报「没加载」交给监督器续接；续接过就算加载着", async () => {
    let access: CodexThreadAccess | null = null;
    const { connections, runtime, abort } = swapCodex(() => access);
    try {
      const threadRef = (await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
      await runtime.prepareTurn();
      expect(connections).toHaveLength(1);
      expect(runtime.isThreadLoaded(threadRef)).toBe(true);
      access = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } } };
      await runtime.prepareTurn();
      expect(connections).toHaveLength(2);
      expect(runtime.isThreadLoaded(threadRef)).toBe(false);
      await runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" });
      expect(runtime.isThreadLoaded(threadRef)).toBe(true);
      await runtime.startTurn(codexTurn(threadRef));
      // 监督器已经续接过：开回合时不再续接一次。
      expect(connections[1]!.of("thread/resume")).toHaveLength(1);
      expect(connections[1]!.of("turn/start")).toHaveLength(1);
    } finally {
      abort.abort();
    }
  });

  it("接入改了、有回合在跑：不等、不换，新回合照旧在旧连接上开（不挂起，委派给 Codex 不会互等）；都结束后下一次发消息时再换", async () => {
    let access: CodexThreadAccess | null = null;
    const { connections, runtime, events, abort } = swapCodex(() => access);
    try {
      const start = async () =>
        (await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
      const busy = await start();
      const other = await start();
      const running = await runtime.startTurn(codexTurn(busy));
      access = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } } };
      await runtime.prepareTurn();
      const second = await runtime.startTurn(codexTurn(other));
      expect(connections).toHaveLength(1);
      expect(connections[0]!.of("turn/start")).toHaveLength(2);
      // 并入进行中回合：回包给的 id 不会再出现，不能让线程永远算「忙」。
      await runtime.startTurn(codexTurn(busy));
      connections[0]!.push(turnCompleted(busy.threadId, running.turnRef.turnId));
      await vi.waitFor(() => expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1));
      // 用旧接入开的回合在会话里说一声（ADR-0004 告知），每个回合一条。
      const pending = events.filter((event) => event.type === "runtime.warning" && JSON.stringify(event.payload).includes("access-change-pending"));
      expect(pending).toHaveLength(2);
      await runtime.prepareTurn();
      expect(connections).toHaveLength(1);
      // 另一个线程没有结束通知、只有「不在运行」的状态通知，也算空闲。
      connections[0]!.push({ kind: "notification", method: "thread/status/changed", params: { threadId: other.threadId, status: { type: "idle" } } });
      await vi.waitFor(() => expect(events.some((event) => event.type === "thread.status-changed")).toBe(true));
      void second;
      await runtime.prepareTurn();
      expect(connections).toHaveLength(2);
      expect(runtime.isThreadLoaded(busy)).toBe(false);
      expect(runtime.isThreadLoaded(other)).toBe(false);
    } finally {
      abort.abort();
    }
  });

  it("「忙」的记号：线程关闭（thread/closed）也清掉；开回合回包已是终态的不记忙", async () => {
    let access: CodexThreadAccess | null = null;
    const { connections, runtime, events, abort } = swapCodex(() => access);
    try {
      const threadRef = (await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
      await runtime.startTurn(codexTurn(threadRef));
      access = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "new-key-1234" } } };
      await runtime.prepareTurn();
      expect(connections).toHaveLength(1);
      connections[0]!.push({ kind: "notification", method: "thread/closed", params: { threadId: threadRef.threadId } });
      await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
      await runtime.prepareTurn();
      expect(connections).toHaveLength(2);
      // 新连接上：回包已是 completed 的回合不把线程记成忙，接入再变也能马上换。
      await runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" });
      connections[1]!.turnStatus = "completed";
      await runtime.startTurn(codexTurn(threadRef));
      access = null;
      await runtime.prepareTurn();
      expect(connections).toHaveLength(3);
    } finally {
      abort.abort();
    }
  });

  it("忙时按新接入建了线程、接入又改回原样：空闲后照样换一次（那个线程带着中间那份接入）", async () => {
    const original: CodexThreadAccess | null = null;
    let access: CodexThreadAccess | null = original;
    const { connections, runtime, events, abort } = swapCodex(() => access);
    try {
      const busy = (await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
      const running = await runtime.startTurn(codexTurn(busy));
      access = { modelProvider: "suduo_key", config: { "model_providers.suduo_key": { experimental_bearer_token: "mid-key-5678" } } };
      const created = (await runtime.startThread({ mode: "create", sessionId: "s-2", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" })).primaryThread.threadRef;
      expect(connections).toHaveLength(1);
      expect(connections[0]!.of("thread/start")[1]!.params).toMatchObject({ modelProvider: "suduo_key" });
      access = original;
      connections[0]!.push(turnCompleted(busy.threadId, running.turnRef.turnId));
      await vi.waitFor(() => expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1));
      await runtime.prepareTurn();
      expect(connections).toHaveLength(2);
      expect(runtime.isThreadLoaded(created)).toBe(false);
    } finally {
      abort.abort();
    }
  });

  it("续接一律显式传服务商：用 Codex 自己的时传配置里的 model_provider；读不到配置就不传（退回线程自己记的）", async () => {
    const { connection, runtime } = codex(() => null);
    connection.config = { model_provider: "mine" };
    const threadRef = { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-1" };
    const resume = { mode: "resume" as const, sessionId: "s-1", threadRef, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask" as const };
    await runtime.startThread(resume);
    expect(connection.of("thread/resume")[0]!.params["modelProvider"]).toBe("mine");
    // 读失败重试一次。
    connection.configFailures = 1;
    await runtime.startThread(resume);
    expect(connection.of("thread/resume")[1]!.params["modelProvider"]).toBe("mine");
    connection.config = null;
    await runtime.startThread(resume);
    expect(connection.of("thread/resume")[2]!.params).not.toHaveProperty("modelProvider");
    // 新建线程不读配置、不传（Codex 自己按配置来）。
    await runtime.startThread({ ...resume, mode: "create" });
    expect(connection.of("thread/start")[0]!.params).not.toHaveProperty("modelProvider");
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

describe("Claude 查询参数", () => {
  const setup = (
    launch: (readonly: boolean, sandbox?: JsonValue) => ClaudeLaunch | null,
    protectedDirs: readonly string[] = [],
    roomDeny: { dirs: readonly string[]; files: readonly string[] } = { dirs: [], files: [] },
  ) => {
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
      launch,
      protectedDirs,
      roomDenyList: () => roomDeny,
      sdk,
    });
    return { runtime, queries };
  };
  const turn = (threadRef: ThreadRef, approvalMode: "ask" | "auto" | "readonly" | "full" = "ask") => ({
    sessionId: "s-1",
    threadRef,
    clientTurnId: "c",
    input: [{ type: "text" as const, text: "hi" }],
    projectRoot: "/repo",
    workspaceRoots: ["/repo"],
    approvalMode,
  });
  const start = async (context: ReturnType<typeof setup>, approvalMode: "ask" | "readonly" = "ask") =>
    (await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode })).primaryThread.threadRef;

  it("用 Claude 自己的：环境照继承，不传设置文件（只读档仍是 S0 的设置对象）", async () => {
    const own = setup(() => null);
    await own.runtime.startTurn(turn(await start(own)));
    await vi.waitFor(() => expect(own.queries).toHaveLength(1));
    expect(own.queries[0]!.options.env).toMatchObject({ ANTHROPIC_API_KEY: "user-own-key", ANTHROPIC_BASE_URL: "https://user.example" });
    expect(own.queries[0]!.options).not.toHaveProperty("settings");

    const readonly = setup(() => null);
    await readonly.runtime.startTurn(turn(await start(readonly, "readonly"), "readonly"));
    await vi.waitFor(() => expect(readonly.queries).toHaveLength(1));
    expect(readonly.queries[0]!.options.settings).toEqual({ disableAllHooks: true });
  });

  it("用 SuDuo 保管的 Key：settings 传这一档的设置文件路径，Key 不进进程环境；只读档用只读那份，只读参数不变（R11）", async () => {
    const { settings, secrets, launch } = stores();
    settings.update({ agents: [{ id: "claude-code", access: "suduo_key" }] });
    secrets.set("agent:claude-code", KEY);
    const context = setup((readonly) => launch.claudeLaunch(readonly));
    await context.runtime.startTurn(turn(await start(context, "readonly"), "readonly"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const options = context.queries[0]!.options;
    expect(String(options.settings)).toMatch(/claude-launch-[0-9a-f]{12}-readonly\.json$/);
    expect(JSON.parse(readFileSync(String(options.settings), "utf8"))).toMatchObject({ disableAllHooks: true, env: { ANTHROPIC_API_KEY: KEY } });
    expect(JSON.stringify(options.env)).not.toContain(KEY);
    expect(options.env).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    expect(options.settingSources).toEqual(["user"]);
  });

  it("用 SuDuo 保管的 Key 时各档位的权限模式不变（设置文件里没有会把档位压成 default 的子进程清洗开关，复核实验 review2/probe.mjs）", async () => {
    const { settings, secrets, launch } = stores();
    settings.update({ agents: [{ id: "claude-code", access: "suduo_key" }] });
    secrets.set("agent:claude-code", KEY);
    const expected = { readonly: "dontAsk", ask: "default", auto: "acceptEdits", full: "bypassPermissions" } as const;
    for (const mode of ["readonly", "ask", "auto", "full"] as const) {
      const context = setup((readonly, sandbox) => launch.claudeLaunch(readonly, sandbox));
      const threadRef = (await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: mode })).primaryThread.threadRef;
      await context.runtime.startTurn(turn(threadRef, mode));
      await vi.waitFor(() => expect(context.queries).toHaveLength(1));
      const options = context.queries[0]!.options;
      expect(options.permissionMode).toBe(expected[mode]);
      const file = JSON.parse(readFileSync(String(options.settings), "utf8"));
      expect(file.env).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
      // 设置是文件路径时 SDK 不允许再传 sandbox 选项（会直接报错、会话起不来）：自动档的沙箱配置在文件里。
      expect(options.sandbox).toBeUndefined();
      if (mode === "auto") expect(file.sandbox).toMatchObject({ enabled: true, autoAllowBashIfSandboxed: true, credentials: { envVars: [{ name: "ANTHROPIC_API_KEY", mode: "deny" }, { name: "ANTHROPIC_AUTH_TOKEN", mode: "deny" }] } });
      else expect(file).not.toHaveProperty("sandbox");
    }
  });

  it("接入改了：下一个回合重启查询（续接）用上新的；没改同一条查询接着用", async () => {
    let launch: ClaudeLaunch | null = { settingsPath: "/data/secrets/claude-launch.json", fingerprint: '{"ANTHROPIC_AUTH_TOKEN":"a"}' };
    const context = setup(() => launch);
    const threadRef = await start(context);
    await context.runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    expect(context.queries[0]!.options.settings).toBe("/data/secrets/claude-launch.json");
    context.queries[0]!.emit(RESULT);
    await context.runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(context.queries[0]!.received).toHaveLength(2));
    context.queries[0]!.emit(RESULT);
    launch = null;
    await context.runtime.startTurn(turn(threadRef));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    expect(context.queries[0]!.closed).toBe(true);
    expect(context.queries[1]!.options).toMatchObject({ resume: threadRef.threadId });
    expect(context.queries[1]!.options).not.toHaveProperty("settings");
  });

  it("所有档位都拒读 SuDuo 的密钥目录（拒绝规则在完全访问档也生效；Read 规则 Claude 也套到 Grep、Glob 上）", async () => {
    const context = setup(() => null, ["/Users/me/.suduo/data/secrets"]);
    await context.runtime.startTurn(turn(await start(context), "full"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    expect(context.queries[0]!.options.disallowedTools).toEqual(["Read(//Users/me/.suduo/data/secrets/**)"]);
    for (const mode of ["readonly", "ask", "auto", "full"] as const) {
      expect(claudePermissionOptions(mode, ["/data/secrets"]).disallowedTools).toContain("Read(//data/secrets/**)");
    }
    expect(claudePermissionOptions("ask").disallowedTools).toEqual([]);
    // 绝对路径要写成 // 开头；Windows 的盘符按 Claude 的写法换成 //c/...
    expect(claudeAbsolutePathRule("Read", "/data/secrets/")).toBe("Read(//data/secrets/**)");
    expect(claudeAbsolutePathRule("Read", "C:\\Users\\me\\AppData\\SuDuo\\secrets")).toBe("Read(//c/Users/me/AppData/SuDuo/secrets/**)");
    // 路径里的通配与特殊字符换成单字符通配 ?（原样写 [1] 会失效、反斜杠转义也不可靠；复核与 2026-10-12 实测）。空格照写。
    expect(claudeAbsolutePathRule("Read", "/Users/me/data [1] (x86)/a*b{1,2}/!#?/secrets")).toBe("Read(//Users/me/data ?1? ?x86?/a?b?1,2?/???/secrets/**)");
  });

  it("房间任务（ADR-0026）：另外拒读清单里的目录与文件；同为只读档的评审不带；原路径与真实路径都拒", async () => {
    const real = mkdtempSync(join(tmpdir(), "suduo-claude-room-"));
    const alias = join(mkdtempSync(join(tmpdir(), "suduo-claude-alias-")), "data");
    symlinkSync(real, alias);
    const protectedDirs = ["/Users/me/.suduo/data/secrets", "/Users/me/.suduo/data/requirements-v2"];
    const room = setup(() => null, protectedDirs, { dirs: [alias, "/Users/me/.claude/projects"], files: ["/Users/me/.claude/.credentials.json"] });
    const threadRef = (await room.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "readonly", roomTask: true })).primaryThread.threadRef;
    await room.runtime.startTurn({ ...turn(threadRef, "readonly"), roomTask: true });
    await vi.waitFor(() => expect(room.queries).toHaveLength(1));
    expect(room.queries[0]!.options.disallowedTools).toEqual(expect.arrayContaining([
      "Read(//Users/me/.suduo/data/secrets/**)",
      "Read(//Users/me/.suduo/data/requirements-v2/**)",
      claudeAbsolutePathRule("Read", alias),
      claudeAbsolutePathRule("Read", realpathSync(real)),
      "Read(//Users/me/.claude/projects/**)",
      // 文件按单个文件写规则（不带 /**）。
      "Read(//Users/me/.claude/.credentials.json)",
    ]));

    const review = setup(() => null, protectedDirs, { dirs: [alias], files: ["/Users/me/.claude/.credentials.json"] });
    await review.runtime.startTurn(turn(await start(review, "readonly"), "readonly"));
    await vi.waitFor(() => expect(review.queries).toHaveLength(1));
    const rules = review.queries[0]!.options.disallowedTools ?? [];
    expect(rules).toEqual(expect.arrayContaining(["Read(//Users/me/.suduo/data/secrets/**)", "Read(//Users/me/.suduo/data/requirements-v2/**)"]));
    expect(rules).not.toContain(claudeAbsolutePathRule("Read", alias));
    expect(rules).not.toContain("Read(//Users/me/.claude/.credentials.json)");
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
        entry: () => ({ enabled: true, binOverride: null, concurrency: null, model: null, contextWindow: null, autoUpgrade: false, ...entry }),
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
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", ...localAuthHeader(application) };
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
      const listed = await application.server.inject({ method: "GET", url: "/api/v1/settings/agents", headers: { host: headers.host, authorization: headers.authorization } });
      expect(listed.body).not.toContain(KEY);
      expect((await call("PUT", "/api/v1/settings/agents/qwen-code/key", { key: KEY })).statusCode).toBe(400);
      // Codex 的接入变了不由本机服务另起重连（换 app-server 在 CodexRuntime 下一次用到连接时串行做，A2 第二轮复核）。
      const restarts = vi.spyOn(application.runtime, "restartConnection");
      await call("PUT", "/api/v1/settings/agents/codex/key", { key: KEY });
      await call("DELETE", "/api/v1/settings/agents/codex/key");
      expect(restarts).not.toHaveBeenCalled();
      // Claude 的启动设置文件：按需生成，删 Key 后跟着清掉。
      expect(readdirSync(join(root, "secrets")).filter((name) => name.startsWith("claude-launch"))).toEqual([]);
      const removed = await call("DELETE", "/api/v1/settings/agents/claude-code/key");
      expect((removed.json() as { agents: Array<{ id: string; keyMasked: string | null }> }).agents.find((agent) => agent.id === "claude-code")?.keyMasked).toBeNull();
    } finally {
      await application.close();
    }
  });
});
