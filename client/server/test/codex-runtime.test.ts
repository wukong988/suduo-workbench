import { describe, expect, it } from "vitest";
import {
  type CodexTransportFactory,
  type JsonRpcId,
  type JsonValue,
  type RpcConnection,
  type RpcInbound,
  type RpcRequestOptions,
  type RuntimeEventDraft,
  toolCallConfirmOptions,
} from "@suduo/client-contracts";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRuntime, LateEvents, withLateEvents } from "../src/infrastructure/runtime/codex/codex-runtime.js";
import { CODEX_TITLE_INSTRUCTIONS } from "../src/infrastructure/runtime/codex/codex-session-title.js";
import type { SuDuoToolGate } from "../src/infrastructure/mcp/tool-gate.js";
import { testToolConsent } from "./helpers/tool-consent.js";
import { ToolConsentService } from "../src/application/session-tools/tool-consent.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";

describe("T4 CodexRuntime", () => {
  it("双层显式传递安全策略并映射四类输入", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    const started = await runtime.startThread({
      mode: "create",
      sessionId: "session-1",
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask" as const,
    });
    await runtime.startTurn({
      sessionId: "session-1",
      threadRef: started.primaryThread.threadRef,
      clientTurnId: "client-turn-1",
      input: [
        { type: "text", text: "hello" },
        { type: "local-image", path: "/tmp/project/image.png" },
        { type: "image-url", url: "https://example.test/image.png" },
        { type: "skill", name: "req", path: "/tmp/project/SKILL.md" },
      ],
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask" as const,
    });

    expect(connection.notifications).toEqual([
      { method: "initialized", params: {} },
    ]);

    const threadStart = connection.requests.find(
      (request) => request.method === "thread/start",
    );
    const turnStart = connection.requests.find(
      (request) => request.method === "turn/start",
    );
    expect(threadStart?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "read-only",
    });
    expect(turnStart?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: false,
      },
      input: [
        { type: "text", text: "hello", text_elements: [] },
        { type: "localImage", path: "/tmp/project/image.png" },
        { type: "image", url: "https://example.test/image.png" },
        { type: "skill", name: "req", path: "/tmp/project/SKILL.md" },
      ],
    });
  });

  it("房间 Agent 档：建线程与续接都按生效配置逐个关掉 MCP、连接器默认关；读不到配置不建线程", async () => {
    const connection = new FakeRpcConnection();
    connection.config = {
      model_provider: "fixture",
      mcp_servers: { figma: { command: "x" }, "corp.jira": { url: "https://jira" } },
      apps: { _default: { enabled: false }, gmail: { enabled: true } },
    };
    const runtime = createRuntime(connection);
    const base = {
      sessionId: "session-room",
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "readonly" as const,
    };
    await runtime.startThread({ ...base, mode: "create" });
    await runtime.startThread({
      ...base,
      mode: "resume",
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-1" },
    });
    const expected = {
      mcp_servers: { figma: { enabled: false }, "corp.jira": { enabled: false } },
      apps: { _default: { enabled: false }, gmail: { enabled: false } },
    };
    expect(asObject(connection.requests.find((request) => request.method === "thread/start")?.params)["config"]).toEqual(expected);
    expect(asObject(connection.requests.find((request) => request.method === "thread/resume")?.params)["config"]).toEqual(expected);
    // 生效配置按项目目录读（含项目级配置）。
    expect(connection.requests.find((request) => request.method === "config/read")?.params).toMatchObject({ cwd: "/tmp/project" });

    // 普通会话不带覆盖。
    await runtime.startThread({ ...base, sessionId: "session-normal", approvalMode: "ask" as const, mode: "create" });
    expect(asObject(connection.requests.filter((request) => request.method === "thread/start").at(-1)?.params)["config"]).toBeUndefined();

    connection.failConfigRead = true;
    await expect(runtime.startThread({ ...base, mode: "create" })).rejects.toThrow("confirm the owner's MCP tools are turned off");
  });

  it("房间任务（ADR-0026）：建线程、续接、回合都用随机名字的权限配置（拒读清单原路径与真实路径、可联网），不传 sandbox；评审等只读会话不变", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "suduo-room-deny-"));
    mkdirSync(join(dataDir, "secrets"));
    const alias = join(mkdtempSync(join(tmpdir(), "suduo-room-alias-")), "data");
    symlinkSync(dataDir, alias);
    const connection = new FakeRpcConnection();
    connection.config = { mcp_servers: { figma: { command: "x" } } };
    const runtime = new CodexRuntime({
      transport: { kind: "stdio", connect: async () => connection },
      codexBin: "fake-codex",
      // macOS（seatbelt）：经软链接给的数据目录、还没建的子目录、被包含的 secrets/、文件：目录归到原路径与真实路径各一条，目录里的文件去掉。
      platform: "darwin",
      roomDenyList: () => ({ dirs: [alias, join(alias, "secrets"), join(alias, "requirements-v2")], files: [join(alias, "secrets", "x.json"), "/tmp/codex-home/auth.json"] }),
    });
    const base = { sessionId: "session-room", projectRoot: "/tmp/project", workspaceRoots: ["/tmp/project"], approvalMode: "readonly" as const };
    const started = await runtime.startThread({ ...base, mode: "create", roomTask: true });
    await runtime.startTurn({
      sessionId: "session-room",
      threadRef: started.primaryThread.threadRef,
      clientTurnId: "c-1",
      input: [{ type: "text", text: "hi" }],
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "readonly",
      roomTask: true,
    });
    await runtime.startThread({ ...base, mode: "resume", roomTask: true, threadRef: started.primaryThread.threadRef });
    await runtime.startTurn({
      sessionId: "session-room",
      threadRef: started.primaryThread.threadRef,
      clientTurnId: "c-2",
      input: [{ type: "text", text: "again" }],
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "readonly",
      roomTask: true,
    });
    const real = realpathSync.native(dataDir);
    const names: string[] = [];
    for (const method of ["thread/start", "thread/resume"]) {
      const params = asObject(connection.requests.find((request) => request.method === method)?.params);
      const name = params["permissions"] as string;
      expect(name).toMatch(/^suduo_room_[A-Za-z0-9]{12}$/);
      names.push(name);
      expect(params).not.toHaveProperty("sandbox");
      expect(params["approvalPolicy"]).toBe("never");
      // 与关掉所有者 MCP / 连接器的覆盖合并在同一个 config 里。
      expect(params["config"]).toEqual({
        mcp_servers: { figma: { enabled: false } },
        apps: { _default: { enabled: false } },
        permissions: { [name]: { filesystem: { ":root": "read", [alias]: "deny", [real]: "deny", "/tmp/codex-home/auth.json": "deny", [realpathSync.native("/tmp") + "/codex-home/auth.json"]: "deny" }, network: { enabled: true } } },
      });
    }
    // 每次建线程 / 续接换一个名字；回合用这个线程当前的名字。
    expect(names[0]).not.toBe(names[1]);
    const turns = connection.requests.filter((request) => request.method === "turn/start").map((request) => asObject(request.params));
    expect(turns.map((turn) => turn["permissions"])).toEqual(names);
    for (const turn of turns) {
      expect(turn).not.toHaveProperty("sandboxPolicy");
      expect(turn["approvalPolicy"]).toBe("never");
    }
    // 房间任务读配置要带各层（核对没有别的层定义这个名字）。
    expect(connection.requests.find((request) => request.method === "config/read")?.params).toMatchObject({ includeLayers: true, cwd: "/tmp/project" });

    // 只读评审（同为 readonly 档、不是房间任务）：照旧只读沙箱 + 关 MCP，不带权限配置。
    const review = await runtime.startThread({ ...base, sessionId: "session-review", mode: "create" });
    await runtime.startTurn({
      sessionId: "session-review",
      threadRef: review.primaryThread.threadRef,
      clientTurnId: "c-3",
      input: [{ type: "text", text: "hi" }],
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "readonly",
    });
    const reviewStart = asObject(connection.requests.filter((request) => request.method === "thread/start").at(-1)?.params);
    expect(reviewStart["sandbox"]).toBe("read-only");
    expect(reviewStart).not.toHaveProperty("permissions");
    expect(asObject(reviewStart["config"])).not.toHaveProperty("permissions");
    const reviewTurn = asObject(connection.requests.filter((request) => request.method === "turn/start").at(-1)?.params);
    expect(reviewTurn["sandboxPolicy"]).toEqual({ type: "readOnly", networkAccess: true });
    expect(reviewTurn).not.toHaveProperty("permissions");
  });

  it("房间任务（ADR-0026）：Linux（bubblewrap）与 Windows 只写实际存在的真实路径——软链接原路径、不存在的路径不写（bwrap 挂载会失败）", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "suduo-room-linux-"));
    mkdirSync(join(dataDir, "secrets"));
    writeFileSync(join(dataDir, "creds.json"), "{}");
    const aliasParent = mkdtempSync(join(tmpdir(), "suduo-room-linux-alias-"));
    const alias = join(aliasParent, "data");
    symlinkSync(dataDir, alias);
    const outside = mkdtempSync(join(tmpdir(), "suduo-room-linux-file-"));
    const file = join(outside, ".claude.json");
    writeFileSync(file, "{}");
    for (const platform of ["linux", "win32"] as const) {
      const connection = new FakeRpcConnection();
      const runtime = new CodexRuntime({
        transport: { kind: "stdio", connect: async () => connection },
        codexBin: "fake-codex",
        platform,
        roomDenyList: () => ({
          dirs: [alias, join(alias, "secrets"), join(dataDir, "not-yet"), "/nowhere/SuDuo Desktop"],
          files: [file, join(outside, "missing.json"), join(dataDir, "creds.json")],
        }),
      });
      await runtime.startThread({ sessionId: "s", projectRoot: "/tmp/project", workspaceRoots: ["/tmp/project"], approvalMode: "readonly", mode: "create", roomTask: true });
      const params = asObject(connection.requests.find((request) => request.method === "thread/start")?.params);
      const profile = asObject(asObject(asObject(params["config"])["permissions"])[params["permissions"] as string]);
      expect(profile["filesystem"]).toEqual({ ":root": "read", [realpathSync.native(dataDir)]: "deny", [realpathSync.native(file)]: "deny" });
    }
  });

  it("房间任务（ADR-0026）：生效的权限配置对不上、有配置层定义了同名配置、读不到配置层 → 不建线程（卸载）、不开回合", async () => {
    const base = { sessionId: "session-room", projectRoot: "/tmp/project", workspaceRoots: ["/tmp/project"], approvalMode: "readonly" as const, roomTask: true };
    // 1. 回报的生效配置是别的（被顶掉、Codex 不认）。
    const overridden = new FakeRpcConnection();
    overridden.activeProfile = () => ({ id: ":read-only", extends: null });
    const first = new CodexRuntime({ transport: { kind: "stdio", connect: async () => overridden }, codexBin: "fake-codex" });
    await expect(first.startThread({ ...base, mode: "create" })).rejects.toThrow("didn't apply SuDuo's permission profile");
    expect(overridden.requests.some((request) => request.method === "thread/unsubscribe")).toBe(true);
    // 带 extends 的也不认。
    const extended = new FakeRpcConnection();
    extended.activeProfile = (requested) => ({ id: requested, extends: ":workspace" });
    await expect(new CodexRuntime({ transport: { kind: "stdio", connect: async () => extended }, codexBin: "fake-codex" }).startThread({ ...base, mode: "create" })).rejects.toThrow("didn't apply");
    // 2. 某一层（例如受信任项目的 .codex/config.toml）定义了这次的名字（名字随机，这里固定下来模拟）。
    const layered = new FakeRpcConnection();
    layered.layers = [
      { name: { type: "user" }, version: "u1", config: {} },
      { name: { type: "project", dotCodexFolder: "/tmp/project/.codex" }, version: "p1", config: { permissions: { suduo_room_fixed0000001: { filesystem: { "/data/secrets": "read" } } } } },
    ];
    const layeredRuntime = new CodexRuntime({ transport: { kind: "stdio", connect: async () => layered }, codexBin: "fake-codex", roomProfileName: () => "suduo_room_fixed0000001" });
    await expect(layeredRuntime.startThread({ ...base, mode: "create" })).rejects.toThrow("defines SuDuo's room permission profile");
    expect(layered.requests.some((request) => request.method === "thread/start")).toBe(false);
    // 3. 读不到配置层（旧版本、includeLayers 不认）。
    const noLayers = new FakeRpcConnection();
    noLayers.layers = null;
    await expect(new CodexRuntime({ transport: { kind: "stdio", connect: async () => noLayers }, codexBin: "fake-codex" }).startThread({ ...base, mode: "create" })).rejects.toThrow("config layers");
    expect(noLayers.requests.some((request) => request.method === "thread/start")).toBe(false);
  });

  it("全局通知不挂到唯一的会话上；currentTime/read 回当前时间，其余非审批请求回「不支持」", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    await runtime.startThread({
      mode: "create",
      sessionId: "session-1",
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask" as const,
    });
    connection.inbound = [
      { kind: "notification", method: "configWarning", params: { summary: "Codex is ignoring 1 unrecognized configuration settings.", details: null } },
      { kind: "server-request", id: 51, method: "currentTime/read", params: { threadId: "thread-1" } },
      { kind: "server-request", id: 52, method: "item/tool/requestUserInput", params: { threadId: "thread-1", turnId: "turn-1" } },
    ];
    const before = Math.floor(Date.now() / 1000);
    const events = [];
    for await (const event of runtime.subscribe({ signal: new AbortController().signal })) {
      events.push(event);
    }
    expect(events[0]?.sessionHint).toBeUndefined();
    const time = connection.responses.find((response) => response.id === 51)?.result as { currentTimeAt: number } | undefined;
    expect(time?.currentTimeAt).toBeGreaterThanOrEqual(before);
    expect(connection.errors).toEqual([{ id: 52, code: -32601, message: expect.stringContaining("item/tool/requestUserInput") }]);
    // 回了「不支持」的请求在时间线上有说明：带 code 与方法名（前端按它渲染），message 是英文兜底。
    expect(events.filter((event) => event.type === "runtime.warning").map((event) => event.payload)).toEqual([
      {
        code: "unsupported-request",
        message: "Codex asked you a question, but SuDuo can't answer it here yet, so it was skipped. Codex will keep going.",
        params: { method: "item/tool/requestUserInput" },
      },
    ]);
    // 仍记为 runtime.unknown，便于排查。
    const requestIds = events
      .filter((event) => event.type === "runtime.unknown")
      .map((event) => asObject(event.payload)["requestId"])
      .filter((id) => id !== undefined);
    expect(requestIds).toEqual(["51", "52"]);
  });

  it("回「不支持」的说明按方法名分支；连接断开补发的恢复事件带 code，message 都是英文兜底", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    await runtime.startThread({
      mode: "create",
      sessionId: "session-1",
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask" as const,
    });
    connection.inbound = [
      { kind: "server-request", id: 61, method: "mcpServer/elicitation/request", params: { threadId: "thread-1" } },
      { kind: "server-request", id: 62, method: "item/somethingNew", params: { threadId: "thread-1" } },
    ];
    connection.failWith = new Error("codex app-server exited");
    const events = [];
    for await (const event of runtime.subscribe({ signal: new AbortController().signal })) {
      events.push(event);
    }
    expect(events.filter((event) => event.type === "runtime.warning").map((event) => event.payload)).toEqual([
      {
        code: "unsupported-request",
        message:
          "Codex asked you to confirm an MCP tool action, but SuDuo doesn't support this kind of confirmation yet, so it was declined for you. Codex will try another way.",
        params: { method: "mcpServer/elicitation/request" },
      },
      {
        code: "unsupported-request",
        message: "Codex sent a request SuDuo doesn't support yet, so it was skipped. Codex will keep going.",
        params: { method: "item/somethingNew" },
      },
    ]);
    const recovery = events.filter((event) => event.type === "runtime.recovery-required");
    expect(recovery.map((event) => event.payload)).toEqual([
      {
        code: "connection-rebuilt",
        message: "The connection to Codex dropped and was re-established. A turn in progress may have been interrupted.",
      },
    ]);
    expect(recovery[0]?.sessionHint).toBe("session-1");
  });

  it("归一化通知并通过不透明 approvalRef 回应审批", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    const started = await runtime.startThread({
      mode: "create",
      sessionId: "session-1",
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask" as const,
    });
    connection.inbound = [
      {
        kind: "notification",
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "item-1",
          delta: "hello",
        },
      },
      {
        kind: "server-request",
        id: 41,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "item-2",
          startedAtMs: 1,
          environmentId: null,
          command: "printf ok",
        },
      },
    ];

    const events = [];
    for await (const event of runtime.subscribe({
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual([
      "message.delta",
      "approval.requested",
    ]);
    expect(events[0]).toMatchObject({
      source: "runtime:codex-local",
      payload: { text: "hello" },
      sessionHint: "session-1",
    });
    const approvalPayload = asObject(events[1]?.payload);
    const approvalRef = String(approvalPayload["approvalRef"]);
    expect(approvalRef).not.toBe("");

    await runtime.approve({
      sessionId: "session-1",
      threadRef: started.primaryThread.threadRef,
      approvalRef,
      decision: "decline",
    });
    expect(connection.responses).toEqual([
      {
        id: 41,
        result: { decision: "decline" },
      },
    ]);
  });

  it("resume、interrupt 与 registry 保持 AgentRuntime 契约", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    const threadRef = {
      runtimeId: "codex-local",
      runtimeKind: "codex",
      threadId: "thread-1",
    };
    await runtime.startThread({
      mode: "resume",
      sessionId: "session-1",
      threadRef,
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask" as const,
    });
    await runtime.interrupt({
      sessionId: "session-1",
      threadRef,
      turnId: "turn-1",
    });

    expect(
      connection.requests.find((request) => request.method === "thread/resume")
        ?.params,
    ).toMatchObject({
      threadId: "thread-1",
      sandbox: "read-only",
    });
    expect(
      connection.requests.find(
        (request) => request.method === "turn/interrupt",
      )?.params,
    ).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });

    const registry = new RuntimeRegistry();
    registry.register(runtime);
    expect(registry.get("codex-local")).toBe(runtime);
    expect(() => registry.register(runtime)).toThrow("duplicate runtime id");
  });

  it("透传官方 Config/Model RPC 的参数，并保留层级与覆盖信息", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    const read = await runtime.configRead({ includeLayers: true, cwd: "/tmp/project" });
    const write = await runtime.configBatchWrite({
      edits: [{ keyPath: "model", mergeStrategy: "upsert", value: "gpt-5.6-sol" }],
      expectedVersion: "user-v1",
      reloadUserConfig: true,
    });
    const models = await runtime.modelList({ limit: 100 });

    expect(connection.requests).toContainEqual({
      method: "config/read",
      params: { includeLayers: true, cwd: "/tmp/project" },
    });
    expect(connection.requests).toContainEqual({
      method: "config/batchWrite",
      params: {
        edits: [{ keyPath: "model", mergeStrategy: "upsert", value: "gpt-5.6-sol" }],
        expectedVersion: "user-v1",
        reloadUserConfig: true,
      },
    });
    expect(connection.requests).toContainEqual({ method: "model/list", params: { limit: 100 } });
    expect(read.layers).toMatchObject([{ version: "user-v1", name: { type: "user" } }]);
    expect(write).toMatchObject({
      status: "okOverridden",
      version: "user-v2",
      overriddenMetadata: { effectiveValue: "gpt-managed" },
    });
    expect(models).toEqual({ data: [{ id: "gpt-5.6-sol" }], nextCursor: null });
  });

  it("透传官方 MCP 状态、OAuth 与重载 RPC 的精确方法名", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);

    await expect(runtime.mcpServerStatusList({ detail: "full" })).resolves.toEqual({
      data: [
        {
          name: "fixture",
          serverInfo: { name: "fixture", version: "1" },
          tools: {},
          resources: [],
          resourceTemplates: [],
          authStatus: "unsupported",
        },
      ],
      nextCursor: null,
    });
    await expect(
      runtime.mcpServerOauthLogin({ name: "fixture", scopes: ["tools.read"] }),
    ).resolves.toEqual({ authorizationUrl: "https://login.fixture/authorize" });
    await expect(runtime.mcpServerRefresh()).resolves.toBeUndefined();

    expect(connection.requests).toContainEqual({
      method: "mcpServerStatus/list",
      params: { detail: "full" },
    });
    expect(connection.requests).toContainEqual({
      method: "mcpServer/oauth/login",
      params: { name: "fixture", scopes: ["tools.read"] },
    });
    expect(connection.requests).toContainEqual({
      method: "config/mcpServer/reload",
      params: undefined,
    });
  });

  it("代理配置热重连后重放额外 skill roots", async () => {
    const first = new FakeRpcConnection();
    const second = new FakeRpcConnection();
    const connections = [first, second];
    const runtime = new CodexRuntime({
      transport: {
        kind: "stdio",
        connect: async () => {
          const connection = connections.shift();
          if (!connection) throw new Error("unexpected connection");
          return connection;
        },
      },
      codexBin: "fake-codex",
    });

    await runtime.setExtraSkillRoots(["/tmp/global-skills"]);
    await runtime.restartConnection("egress proxy settings changed");
    await runtime.listSkills("/tmp/project");

    expect(first.requests).toContainEqual({
      method: "skills/extraRoots/set",
      params: { extraRoots: ["/tmp/global-skills"] },
    });
    expect(second.requests).toContainEqual({
      method: "skills/extraRoots/set",
      params: { extraRoots: ["/tmp/global-skills"] },
    });
  });
});

describe("SuDuo 工具调用前确认（能力层一期 C1-2，2026-10-12 实测形状）", () => {
  const startedCall = (id: string, tool: string, args: JsonValue): RpcInbound => ({
    kind: "notification",
    method: "item/started",
    params: { threadId: "thread-1", turnId: "turn-1", item: { type: "mcpToolCall", id, server: "suduo", tool, status: "inProgress", arguments: args, readOnlyHint: false } },
  });
  const elicitation = (id: number, toolParams: JsonValue, tool = "x", serverName = "suduo"): RpcInbound => ({
    kind: "server-request",
    id,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      serverName,
      mode: "form",
      _meta: { codex_approval_kind: "mcp_tool_call", tool_description: "d", tool_params: toolParams, tool_params_display: [] },
      message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
      requestedSchema: { type: "object", properties: {} },
    },
  });
  const start = async (runtime: CodexRuntime) =>
    (await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/tmp/project", workspaceRoots: ["/tmp/project"], approvalMode: "ask" })).primaryThread.threadRef;
  const drain = async (runtime: CodexRuntime) => {
    const events = [];
    for await (const event of runtime.subscribe({ signal: new AbortController().signal })) events.push(event);
    return events;
  };

  it("写工具：按参数对上进行中的调用弹 SuDuo 的确认卡；同意 / 完全同意回 accept（不回 persist），拒绝回 decline", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection, testToolConsent());
    const threadRef = await start(runtime);
    connection.inbound = [
      startedCall("call-a", "shop_db__create_item", { title: "A" }),
      startedCall("call-b", "comment_submit", { body: "B" }),
      elicitation(71, { body: "B" }),
      elicitation(72, { title: "A" }),
      // 对不上进行中的调用：从说明里取工具名
      elicitation(73, { title: "C" }, "shop_db__create_item"),
    ];
    const cards = (await drain(runtime)).filter((event) => event.type === "approval.requested").map((event) => asObject(event.payload));
    expect(cards).toHaveLength(3);
    expect(cards[0]).toMatchObject({
      nativeMethod: "mcpServer/elicitation/request",
      subject: "tool",
      request: { itemId: "call-b", tool: "comment_submit" },
      toolCall: { tool: "comment_submit", source: { kind: "suduo" }, risk: "write", arguments: { body: "B" }, agentName: "Codex", channel: "agent" },
    });
    expect((cards[0]!["options"] as JsonValue[]).map((option) => asObject(option)["id"])).toEqual(["accept", "acceptForSession", "decline"]);
    expect(cards[1]).toMatchObject({
      request: { itemId: "call-a" },
      display: { toolName: "Shop DB · create_item" },
      toolCall: { tool: "shop_db__create_item", upstreamTool: "create_item", source: { kind: "capability", capabilityId: "cap-1", name: "Shop DB" } },
    });
    expect(cards[2]).toMatchObject({ request: { itemId: null }, toolCall: { tool: "shop_db__create_item", arguments: { title: "C" } } });
    for (const [index, decision] of (["accept", "acceptForSession", "decline"] as const).entries()) {
      await runtime.approve({ sessionId: "s-1", threadRef, approvalRef: String(cards[index]!["approvalRef"]), decision });
    }
    expect(connection.responses).toEqual([
      { id: 71, result: { action: "accept" } },
      { id: 72, result: { action: "accept" } },
      { id: 73, result: { action: "decline" } },
    ]);
  });

  it("Lark 写工具（X4，K10 / K11 / K22）：卡上带「当前 → 写入后」的预览；删除卡没有「完全同意」，已完全同意也照样问；Lark 不能用时不出卡、回 accept 且不记票", async () => {
    const connection = new FakeRpcConnection();
    const consent = new ToolConsentService({
      grantFor: (sessionId) =>
        sessionId === "s-1" ? { sessionId, toolNames: ["suduo_lark_record_update", "suduo_lark_record_delete", "suduo_lark_record_create"], toolTimeoutSec: 600 } : null,
      approvals: { listBySession: () => [] },
    });
    const larkChange = {
      operation: "update" as const,
      record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" },
      fields: [{ name: "状态", current: "开发中", next: "测试中" }],
      identity: { name: "小苏" },
    };
    const extrasCalls: Array<{ tool: string; args: unknown }> = [];
    const gate: SuDuoToolGate = {
      describe: (sessionId, tool) => consent.describe(sessionId, tool),
      preCall: (sessionId, tool, options) => consent.preCall(sessionId, tool, options),
      cardExtras: async (_sessionId, tool, args) => {
        extrasCalls.push({ tool, args });
        if (tool === "lark_record_create") return { skip: true };
        return { options: toolCallConfirmOptions(tool), ...(tool === "lark_record_update" ? { larkChange } : {}) };
      },
    };
    const runtime = createRuntime(connection, gate);
    await start(runtime);
    consent.grantFullConsent("s-1");
    connection.lingerMs = 50;
    connection.inbound = [startedCall("call-d", "lark_record_delete", { record_id: "rec9" }), elicitation(101, { record_id: "rec9" })];
    const events = await drain(runtime);
    const cards = events.filter((event) => event.type === "approval.requested").map((event) => asObject(event.payload));
    // 删除：已完全同意也出卡，卡上只有同意 / 拒绝。
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ toolCall: { tool: "lark_record_delete", risk: "write", channel: "agent" } });
    expect((cards[0]!["options"] as JsonValue[]).map((option) => asObject(option)["id"])).toEqual(["accept", "decline"]);
    expect(connection.responses).toEqual([]);
    expect(consent.takeTicket("s-1", "lark_record_delete")).toBe(false);

    // 没有完全同意时：改字段的卡上带预览；Lark 不能用（skip）时新建不出卡、回 accept、不发通行票（工具服务那边会兜底说明或再问）。
    const second = new FakeRpcConnection();
    const fresh = new ToolConsentService({
      grantFor: (sessionId) => (sessionId === "s-1" ? { sessionId, toolNames: ["suduo_lark_record_update", "suduo_lark_record_create"], toolTimeoutSec: 600 } : null),
      approvals: { listBySession: () => [] },
    });
    const runtime2 = createRuntime(second, { ...gate, describe: (a, b) => fresh.describe(a, b), preCall: (a, b, c) => fresh.preCall(a, b, c) });
    await start(runtime2);
    second.lingerMs = 50;
    second.inbound = [
      startedCall("call-u", "lark_record_update", { fields: { 状态: "测试中" } }),
      elicitation(103, { fields: { 状态: "测试中" } }),
      startedCall("call-c", "lark_record_create", { fields: { 需求名: "新" } }),
      elicitation(102, { fields: { 需求名: "新" } }),
    ];
    const update = (await drain(runtime2)).filter((event) => event.type === "approval.requested").map((event) => asObject(event.payload));
    expect(update).toHaveLength(1);
    expect(update[0]).toMatchObject({ toolCall: { tool: "lark_record_update", larkChange } });
    expect((update[0]!["options"] as JsonValue[]).map((option) => asObject(option)["id"])).toEqual(["accept", "acceptForSession", "decline"]);
    expect(extrasCalls.find((call) => call.tool === "lark_record_update")?.args).toEqual({ fields: { 状态: "测试中" } });
    expect(second.responses).toEqual([{ id: 102, result: { action: "accept" } }]);
    expect(fresh.takeTicket("s-1", "lark_record_create")).toBe(false);
  });

  it("出卡前的补充慢（X4 复核）：不卡住所有会话共用的消息循环，后面的消息先交出；备卡期间被撤回就不出卡、不回包", async () => {
    const consent = new ToolConsentService({
      grantFor: (sessionId) => (sessionId === "s-1" ? { sessionId, toolNames: ["suduo_lark_record_update", "suduo_comment_submit"], toolTimeoutSec: 600 } : null),
      approvals: { listBySession: () => [] },
    });
    const slowGate: SuDuoToolGate = {
      describe: (sessionId, tool) => consent.describe(sessionId, tool),
      preCall: (sessionId, tool, options) => consent.preCall(sessionId, tool, options),
      cardExtras: (_sessionId, tool) => new Promise((resolve) => setTimeout(() => resolve({ options: toolCallConfirmOptions(tool) }), 80)),
    };
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection, slowGate);
    await start(runtime);
    connection.lingerMs = 200;
    connection.inbound = [
      startedCall("call-u", "lark_record_update", { fields: { 状态: "测试中" } }),
      elicitation(111, { fields: { 状态: "测试中" } }),
      // 备卡期间又来的消息：照常先交出。
      startedCall("call-c", "comment_submit", { body: "后来的" }),
    ];
    const events = await drain(runtime);
    const cardIndex = events.findIndex((event) => event.type === "approval.requested");
    const laterIndex = events.findIndex((event) => event.type !== "approval.requested" && JSON.stringify(event.payload).includes("call-c"));
    expect(cardIndex).toBeGreaterThan(-1);
    expect(laterIndex).toBeGreaterThan(-1);
    expect(laterIndex).toBeLessThan(cardIndex);

    const withdrawn = new FakeRpcConnection();
    const runtime2 = createRuntime(withdrawn, slowGate);
    await start(runtime2);
    withdrawn.lingerMs = 200;
    withdrawn.inbound = [
      startedCall("call-u", "lark_record_update", { fields: { 状态: "测试中" } }),
      elicitation(112, { fields: { 状态: "测试中" } }),
      { kind: "notification", method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 112 } },
    ];
    const events2 = await drain(runtime2);
    expect(events2.filter((event) => event.type === "approval.requested")).toHaveLength(0);
    expect(withdrawn.responses).toEqual([]);
  });

  it("只读工具、本会话已完全同意的写：直接回 accept，不出卡（完全同意时给工具服务留通行票与标注）", async () => {
    const connection = new FakeRpcConnection();
    const consent = testToolConsent();
    const runtime = createRuntime(connection, consent);
    await start(runtime);
    consent.grantFullConsent("s-1");
    connection.inbound = [startedCall("call-r", "shop_db__lookup", { id: "1" }), elicitation(81, { id: "1" }), startedCall("call-w", "shop_db__create_item", { title: "W" }), elicitation(82, { title: "W" })];
    const events = await drain(runtime);
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(0);
    expect(connection.responses).toEqual([
      { id: 81, result: { action: "accept" } },
      { id: 82, result: { action: "accept" } },
    ]);
    expect(consent.takeTicket("s-1", "shop_db__create_item")).toBe(true);
    expect(consent.takeConsentMark("s-1", "shop_db__create_item")).toBe(true);
    expect(consent.takeTicket("s-1", "shop_db__lookup")).toBe(false);
  });

  it("回合中断（serverRequest/resolved）撤卡、迟到的决定不再回包；别家 MCP 的征求同意照旧回「不支持」", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection, testToolConsent());
    const threadRef = await start(runtime);
    connection.inbound = [
      startedCall("call-a", "shop_db__create_item", { title: "A" }),
      elicitation(91, { title: "A" }),
      { kind: "notification", method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } },
      { kind: "notification", method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 91 } },
      elicitation(92, { q: 1 }, "search", "github"),
    ];
    const events = await drain(runtime);
    const card = asObject(events.find((event) => event.type === "approval.requested")!.payload);
    const withdrawn = events.filter((event) => event.type === "approval.withdrawn");
    expect(withdrawn.map((event) => asObject(event.payload)["approvalRef"])).toEqual([card["approvalRef"]]);
    expect(withdrawn[0]?.sessionHint).toBe("s-1");
    await expect(runtime.approve({ sessionId: "s-1", threadRef, approvalRef: String(card["approvalRef"]), decision: "accept" })).rejects.toThrow(/not pending/);
    expect(connection.responses.filter((response) => response.id === 91)).toEqual([]);
    expect(connection.errors.map((error) => error.id)).toEqual([92]);
  });

  it("只读档的线程：写调用的征求同意（万一来了）即使已完全同意也回 decline、不记票（复核第二轮中 1）", async () => {
    const connection = new FakeRpcConnection();
    const consent = testToolConsent();
    consent.grantFullConsent("s-1");
    const runtime = createRuntime(connection, consent);
    await runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/tmp/project", workspaceRoots: ["/tmp/project"], approvalMode: "readonly" });
    connection.inbound = [startedCall("call-a", "shop_db__create_item", { title: "A" }), elicitation(97, { title: "A" })];
    const events = await drain(runtime);
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(0);
    expect(connection.responses).toEqual([{ id: 97, result: { action: "decline" } }]);
    expect(consent.takeTicket("s-1", "shop_db__create_item")).toBe(false);
  });

  it("没接闸门：令牌授予的 SuDuo 工具按固定清单（只读放行、发评论出卡），认不出的照样出卡", async () => {
    const connection = new FakeRpcConnection();
    const runtime = createRuntime(connection);
    await runtime.startThread({
      mode: "create",
      sessionId: "s-1",
      projectRoot: "/tmp/project",
      workspaceRoots: ["/tmp/project"],
      approvalMode: "ask",
      toolServer: { url: "http://127.0.0.1:1/mcp", token: "t", toolTimeoutSec: 600, tools: ["comment_submit", "requirement_get"] },
    });
    connection.inbound = [
      startedCall("c0", "requirement_get", {}),
      elicitation(94, {}),
      startedCall("c1", "comment_submit", { body: "x" }),
      elicitation(95, { body: "x" }),
      elicitation(96, { title: "y" }, "unknown_tool"),
    ];
    const events = await drain(runtime);
    expect(connection.responses).toEqual([{ id: 94, result: { action: "accept" } }]);
    expect(events.filter((event) => event.type === "approval.requested").map((event) => asObject(asObject(event.payload)["toolCall"])["tool"])).toEqual(["comment_submit", "unknown_tool"]);
  });
});

class FakeRpcConnection implements RpcConnection {
  readonly connectionId = "fake-connection";
  readonly transportKind = "stdio" as const;
  readonly requests: Array<{ method: string; params: JsonValue | undefined }> =
    [];
  readonly responses: Array<{ id: JsonRpcId; result: JsonValue }> = [];
  readonly errors: Array<{ id: JsonRpcId; code: number; message: string }> = [];
  readonly notifications: Array<{
    method: string;
    params: JsonValue | undefined;
  }> = [];
  inbound: RpcInbound[] = [];
  /** config/read 回的生效配置。 */
  config: Record<string, JsonValue> = { model_provider: "fixture" };
  failConfigRead = false;
  /** config/read 带 includeLayers 时回的各层（默认一个空的用户层）。 */
  layers: JsonValue[] | null = [{ name: { type: "user" }, version: "user-v1", config: {} }];
  /** 建线程 / 续接回报的生效权限配置；不设时照抄请求里的 permissions（房间任务），没带就是 null。 */
  activeProfile: ((requested: string | null) => JsonValue) | null = null;
  /** 送完 inbound 后让消息流抛出这个错误（模拟连接异常断开）。 */
  failWith: Error | null = null;
  /** 送完 inbound 后消息流再等这么久才结束。 */
  lingerMs = 0;

  async request(
    method: string,
    params: JsonValue | undefined,
    options: RpcRequestOptions,
  ): Promise<JsonValue> {
    void options;
    this.requests.push({ method, params });
    if (method === "initialize") {
      return { userAgent: "fake" };
    }
    if (method === "thread/start" || method === "thread/resume") {
      const requested = params !== null && typeof params === "object" && !Array.isArray(params) && typeof params["permissions"] === "string" ? params["permissions"] : null;
      return {
        thread: {
          id: "thread-1",
        },
        activePermissionProfile: this.activeProfile !== null ? this.activeProfile(requested) : requested === null ? null : { id: requested, extends: null },
      };
    }
    if (method === "turn/start") {
      return {
        turn: {
          id: "turn-1",
        },
      };
    }
    if (method === "config/read") {
      if (this.failConfigRead) throw new Error("config/read timed out");
      return {
        config: this.config,
        origins: { model_provider: { name: { type: "user" }, version: "user-v1" } },
        layers: this.layers,
      };
    }
    if (method === "config/batchWrite") {
      return {
        status: "okOverridden",
        version: "user-v2",
        overriddenMetadata: {
          effectiveValue: "gpt-managed",
          message: "managed policy",
          overridingLayer: { name: { type: "enterpriseManaged" }, version: "managed-v1" },
        },
      };
    }
    if (method === "model/list") {
      return { data: [{ id: "gpt-5.6-sol" }], nextCursor: null };
    }
    if (method === "mcpServerStatus/list") {
      return {
        data: [
          {
            name: "fixture",
            serverInfo: { name: "fixture", version: "1" },
            tools: {},
            resources: [],
            resourceTemplates: [],
            authStatus: "unsupported",
          },
        ],
        nextCursor: null,
      };
    }
    if (method === "mcpServer/oauth/login") {
      return { authorizationUrl: "https://login.fixture/authorize" };
    }
    if (method === "config/mcpServer/reload") {
      return {};
    }
    return {};
  }

  async respond(id: JsonRpcId, result: JsonValue): Promise<void> {
    this.responses.push({ id, result });
  }
  async respondError(id: JsonRpcId, code: number, message: string): Promise<void> {
    this.errors.push({ id, code, message });
  }

  async notify(method: string, params: JsonValue | undefined): Promise<void> {
    this.notifications.push({ method, params });
  }

  async *messages(options: {
    signal: AbortSignal;
  }): AsyncIterable<RpcInbound> {
    void options;
    yield* this.inbound;
    // 消息送完后连接再开一会儿（异步备好的确认卡要在连接还在时交出来）。
    if (this.lingerMs > 0) await new Promise((resolve) => setTimeout(resolve, this.lingerMs));
    if (this.failWith !== null) throw this.failWith;
  }

  async close(): Promise<void> {}
}

function createRuntime(connection: FakeRpcConnection, toolGate?: SuDuoToolGate): CodexRuntime {
  const transport: CodexTransportFactory = {
    kind: "stdio",
    connect: async () => connection,
  };
  return new CodexRuntime({
    transport,
    codexBin: "fake-codex",
    ...(toolGate === undefined ? {} : { toolGate }),
  });
}

function asObject(value: JsonValue | undefined): Record<string, JsonValue> {
  if (value === null || value === undefined || typeof value !== "object") {
    throw new Error("expected object");
  }
  return value as Record<string, JsonValue>;
}

describe("withLateEvents：Codex 消息与异步备好的确认卡合成一条流（X4 复核）", () => {
  const event = (type: string) => ({ source: "test", type, payload: {}, threadRef: null, turnRef: null, ts: 0, dedupeKey: type }) as unknown as RuntimeEventDraft;
  const note = (method: string) => ({ kind: "notification", method, params: {} }) as unknown as RpcInbound;

  it("每次等都是新的 promise（不在同一个上越挂越多，独立复核 H1）；push 叫醒正在等的那一个", async () => {
    const late = new LateEvents();
    expect(late.changed()).not.toBe(late.changed());
    let woke = false;
    void late.changed().then(() => (woke = true));
    late.push(event("a"));
    await Promise.resolve();
    expect(woke).toBe(true);
    expect(late.take().map((item) => item.type)).toEqual(["a"]);
    late.push(event("b"));
    expect(late.discard((item) => item.type === "b")).toBe(true);
    expect(late.discard((item) => item.type === "b")).toBe(false);
    expect(late.take()).toEqual([]);
  });

  it("等 Codex 下一条消息时卡片先备好：先交出卡片，正在等的那条消息不丢、按顺序接着交", async () => {
    const late = new LateEvents();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    async function* messages(): AsyncIterable<RpcInbound> {
      yield note("first");
      await gate;
      yield note("second");
    }
    const seen: string[] = [];
    const run = (async () => {
      for await (const next of withLateEvents(messages(), late)) {
        seen.push("event" in next ? `event:${next.event.type}` : `message:${(next.message as { method: string }).method}`);
        if (seen.length === 2) release();
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 10));
    late.push(event("card"));
    await run;
    expect(seen).toEqual(["message:first", "event:card", "message:second"]);
  });
});

describe("会话自动命名（Codex 临时线程）", () => {
  const input = {
    sessionId: "s-1",
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "main-thread" },
    cwd: "/repo",
    firstMessage: "订单列表接口超时",
    model: null,
  };

  it("另开一条连接建临时线程：只读、不审批、关掉所有者的 MCP、换成起名说明、用系统临时目录；接入与模型照常；用完关掉", async () => {
    let closed = 0;
    const connection = new FakeRpcConnection();
    connection.close = async () => {
      closed += 1;
    };
    connection.config = { model_provider: "fixture", mcp_servers: { github: { command: "gh" } } };
    connection.inbound = [
      { kind: "notification", method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", id: "m", text: '{"title":"OrderService 分页查询超时"}' } } },
      { kind: "notification", method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } },
    ];
    let connects = 0;
    const runtime = new CodexRuntime({
      transport: {
        kind: "stdio",
        connect: async () => {
          connects += 1;
          return connection;
        },
      },
      codexBin: "fake-codex",
      access: () => ({ modelProvider: "suduo_key", config: { "model_providers.suduo_key.base_url": "https://relay.test" }, model: "gpt-6-sol" }),
    });
    expect(await runtime.sessionTitle(input)).toBe('{"title":"OrderService 分页查询超时"}');
    expect(connection.requests.map((request) => request.method)).toEqual(["initialize", "config/read", "thread/start", "turn/start"]);
    const thread = asObject(connection.requests[2]!.params);
    expect(thread).toMatchObject({
      cwd: tmpdir(),
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: CODEX_TITLE_INSTRUCTIONS,
      modelProvider: "suduo_key",
      model: "gpt-6-sol",
      config: { mcp_servers: { github: { enabled: false } }, "model_providers.suduo_key.base_url": "https://relay.test" },
    });
    expect(thread).not.toHaveProperty("dynamicTools");
    expect(asObject(connection.requests[3]!.params)).toMatchObject({ threadId: "thread-1", effort: "low" });
    expect(closed).toBe(1);

    // 会话选了模型就用会话的。
    await runtime.sessionTitle({ ...input, model: "gpt-5.6-sol" });
    expect(asObject(connection.requests.filter((request) => request.method === "thread/start").at(-1)!.params)["model"]).toBe("gpt-5.6-sol");
    // 只取已有名字（启动补名）、没有文字时不调用。
    expect(await runtime.sessionTitle({ ...input, mayGenerate: false })).toBeNull();
    expect(await runtime.sessionTitle({ ...input, firstMessage: "  " })).toBeNull();
    expect(connects).toBe(2);
    expect(closed).toBe(2);
  });

  it("读不到配置（确认不了所有者的 MCP 已关掉）：不建线程、不起名", async () => {
    const connection = new FakeRpcConnection();
    connection.failConfigRead = true;
    const runtime = new CodexRuntime({ transport: { kind: "stdio", connect: async () => connection }, codexBin: "fake-codex" });
    expect(await runtime.sessionTitle(input)).toBeNull();
    expect(connection.requests.map((request) => request.method)).toEqual(["initialize", "config/read"]);
  });

  it("连不上、出错都返回 null，不抛错", async () => {
    const runtime = new CodexRuntime({
      transport: {
        kind: "stdio",
        connect: async () => {
          throw new Error("spawn failed");
        },
      },
      codexBin: "fake-codex",
    });
    expect(await runtime.sessionTitle(input)).toBeNull();
  });
});
