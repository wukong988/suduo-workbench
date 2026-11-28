// 测试用的假 ACP Agent（多 Agent S4）：按提示词里的关键字走不同剧本，收到的调用逐行写进 FAKE_ACP_LOG。
// 用法：node fake-acp-agent.mjs（stdin / stdout 走 ACP）。
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, RequestError, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const record = (entry) => {
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(entry) + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const modes = { currentModeId: "default", availableModes: ["default", "autoEdit", "auto", "yolo", "plan"].map((id) => ({ id, name: id })) };
const cancelled = new Set();
let sessionCount = 0;
// FAKE_ACP_CONFIG=1：会话带模型与思考档位配置项（A4），set_config_option 记下并回新状态。
const withConfig = process.env.FAKE_ACP_CONFIG === "1";
const config = { model: "fast-1", thought: "medium" };
const configOptions = () => [
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: config.model,
    options: [
      { group: "fast", name: "Fast", options: [{ value: "fast-1", name: "Fast One" }] },
      { group: "smart", name: "Smart", options: [{ value: "smart-2", name: "Smart Two" }, { value: "Bad Value!", name: "Bad" }] },
    ],
  },
  { id: "thought", name: "Thinking", category: "thought_level", type: "select", currentValue: config.thought, options: ["low", "medium", "high"].map((value) => ({ value, name: value })) },
];

class FakeAgent {
  constructor(connection) {
    this.connection = connection;
  }

  async initialize(params) {
    record({ method: "initialize", clientCapabilities: params.clientCapabilities });
    const mcpCapabilities = process.env.FAKE_ACP_NO_MCP_CAP === "1" ? {} : { http: true };
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities },
      authMethods: [],
    };
  }

  async newSession(params) {
    record({ method: "session/new", cwd: params.cwd, argv: process.argv.slice(2), mcpServers: params.mcpServers, env: { OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null, NO_PROXY: process.env.NO_PROXY ?? null } });
    if (process.env.FAKE_ACP_AUTH_REQUIRED === "1") throw RequestError.authRequired();
    sessionCount += 1;
    return { sessionId: `fake-${String(process.pid)}-${String(sessionCount)}`, modes, ...(withConfig ? { configOptions: configOptions() } : {}) };
  }

  async loadSession(params) {
    record({ method: "session/load", sessionId: params.sessionId, argv: process.argv.slice(2), mcpServers: params.mcpServers, env: { OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null } });
    // 回放历史：这些更新不该进账本。
    await this.update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
    await this.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
    return { modes, ...(withConfig ? { configOptions: configOptions() } : {}) };
  }

  async setSessionConfigOption(params) {
    record({ method: "session/set_config_option", configId: params.configId, value: params.value });
    if (params.configId === "model") config.model = params.value;
    if (params.configId === "thought") config.thought = params.value;
    return { configOptions: configOptions() };
  }

  async setSessionMode(params) {
    record({ method: "session/set_mode", modeId: params.modeId });
    return {};
  }

  async authenticate() {
    return {};
  }

  async cancel(params) {
    record({ method: "session/cancel" });
    cancelled.add(params.sessionId);
  }

  async prompt(params) {
    const sessionId = params.sessionId;
    cancelled.delete(sessionId);
    const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    record({ method: "session/prompt", prompt: params.prompt.map((block) => (block.type === "image" ? { type: "image", mimeType: block.mimeType } : block)) });
    if (text.includes("crash")) {
      process.exit(3);
    }
    if (text.includes("title-temp")) {
      // 有的 Agent 先发临时的默认名（之后才换成起好的名）。
      await this.update(sessionId, { sessionUpdate: "session_info_update", title: "New session - 2026-10-19T10:00:00.000Z" });
      await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    }
    if (text.includes("title-me")) {
      // 会话自动命名：Agent 经 session_info_update 发会话名（不进时间线）。
      await this.update(sessionId, { sessionUpdate: "session_info_update", title: "Fake 会话名" });
      await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    }
    if (text.includes("hello")) {
      await this.update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
      await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } });
      await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " there" } });
      return { stopReason: "end_turn" };
    }
    if (text.includes("edit-permission ")) {
      // 编辑类权限请求，rawInput 由消息给出（apply_patch 这类不带位置的写法）；第一条消息前有 SuDuo 的说明。
      const rawInput = JSON.parse(text.slice(text.indexOf("edit-permission ") + "edit-permission ".length));
      const response = await this.connection.requestPermission({
        sessionId,
        toolCall: { toolCallId: "call-patch", title: "apply_patch", kind: "edit", rawInput },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      record({ method: "permission-answer", outcome: response.outcome });
      return { stopReason: response.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" };
    }
    if (text.includes("tool-permission-always ")) {
      // 只给「总是允许 / 总是拒绝」的 Agent（没有「允许一次」）。
      const spec = text.slice(text.indexOf("tool-permission-always ") + "tool-permission-always ".length).trim();
      const [kind, title] = spec.split("|");
      const response = await this.connection.requestPermission({
        sessionId,
        toolCall: { toolCallId: "call-tool", title, kind, rawInput: {} },
        options: [
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject-always", name: "Always reject", kind: "reject_always" },
        ],
      });
      record({ method: "permission-answer", outcome: response.outcome });
      return { stopReason: response.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" };
    }
    if (text.includes("tool-permission ")) {
      // 工具的权限请求：「tool-permission <kind>|<标题>[|<name>|<jsonRawInput>]」，kind 为 other 时即 Gemini / Antigravity 报 MCP 工具的写法。
      const spec = text.slice(text.indexOf("tool-permission ") + "tool-permission ".length).trim();
      const [kind, title, name, rawJson] = spec.split("|");
      const rawInput = rawJson ? JSON.parse(rawJson) : {};
      const response = await this.connection.requestPermission({
        sessionId,
        toolCall: { toolCallId: "call-tool", title, ...(name ? { name } : {}), kind, rawInput },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      record({ method: "permission-answer", outcome: response.outcome });
      return { stopReason: response.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" };
    }
    if (text.includes("two-step-permission")) {
      await sleep(50);
      if (cancelled.has(sessionId)) return { stopReason: "cancelled" };
      const response = await this.connection.requestPermission({
        sessionId,
        toolCall: { toolCallId: "call-mid", title: "Bypass sandbox command", kind: "execute", rawInput: { CommandLine: "curl https://example.com" } },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      record({ method: "permission-answer", outcome: response.outcome });
      return { stopReason: response.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" };
    }
    if (text.includes("permission")) {
      await this.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call-rm", title: "rm -rf build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } });
      const response = await this.connection.requestPermission({
        sessionId,
        toolCall: { toolCallId: "call-rm", title: "rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      record({ method: "permission-answer", outcome: response.outcome });
      if (response.outcome.outcome === "cancelled") return { stopReason: "cancelled" };
      const allowed = response.outcome.optionId.startsWith("allow");
      await this.update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-rm",
        status: allowed ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text: allowed ? "removed" : "denied" } }],
      });
      return { stopReason: "end_turn" };
    }
    if (text.includes("edit")) {
      await this.update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "call-edit",
        title: "Edit src/a.ts",
        kind: "edit",
        status: "completed",
        locations: [{ path: `${process.cwd()}/src/a.ts` }],
        content: [{ type: "diff", path: `${process.cwd()}/src/a.ts`, oldText: "a\nb\n", newText: "a\nB\n" }],
      });
      return { stopReason: "end_turn" };
    }
    if (text.includes("bg-subagent")) {
      await this.update(sessionId, { sessionUpdate: "subagent_update", sessionId: "sub-1", state: { state: "running" }, title: "Researcher" });
      await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "spawned" } });
      setTimeout(() => {
        void (async () => {
          if (cancelled.has(sessionId)) return;
          await this.update(sessionId, { sessionUpdate: "subagent_update", sessionId: "sub-1", state: { state: "idle" }, title: "Researcher" });
          if (text.includes("bg-subagent-silent")) return;
          await sleep(30);
          if (cancelled.has(sessionId)) return;
          await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wakeup summary" } });
        })();
      }, 30);
      return { stopReason: "end_turn" };
    }
    if (text.includes("suduo")) {
      await this.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call-suduo", title: "suduo_requirement_get", kind: "other", status: "in_progress", rawInput: {} });
      await this.update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call-suduo", status: "completed", content: [{ type: "content", content: { type: "text", text: "REQ-1" } }] });
      await this.update(sessionId, { sessionUpdate: "plan", entries: [{ content: "read requirement", priority: "high", status: "completed" }] });
      await this.update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 128000 });
      return { stopReason: "end_turn" };
    }
    if (text.includes("slow")) {
      for (let i = 0; i < 200; i++) {
        if (cancelled.has(sessionId)) return { stopReason: "cancelled" };
        await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } });
        await sleep(20);
      }
      return { stopReason: "end_turn" };
    }
    await this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    return { stopReason: "end_turn" };
  }

  update(sessionId, update) {
    return this.connection.sessionUpdate({ sessionId, update });
  }
}

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
new AgentSideConnection((connection) => new FakeAgent(connection), stream);
