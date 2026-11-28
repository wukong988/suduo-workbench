import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonValue, RuntimeEventDraft, ThreadRef } from "@suduo/client-contracts";
import { acpProfile, pickMode } from "../src/infrastructure/runtime/acp/acp-profiles.js";
import { AcpRuntime, describeAcpPermission, isAuthError, type AcpModelConfig } from "../src/infrastructure/runtime/acp/acp-runtime.js";
import { AcpTurnTranslator, editPaths, suDuoPermissionTool, suDuoToolName, type TranslatedEvent } from "../src/infrastructure/runtime/acp/acp-translator.js";
import type { SuDuoToolGate } from "../src/infrastructure/mcp/tool-gate.js";
import { testToolConsent } from "./helpers/tool-consent.js";

/** 多 Agent S4：标准 ACP 运行时（ADR-0014，技术设计 2.4、4.1、4.2；S0 实测）。 */

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const dirs: string[] = [];
const runtimes: AcpRuntime[] = [];
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function items(events: TranslatedEvent[], type: string): Record<string, JsonValue>[] {
  return events.filter((event) => event.type === type).map((event) => (event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>);
}

describe("ACP 更新翻译成 SuDuo 的条目", () => {
  const translator = () => {
    const t = new AcpTurnTranslator({ threadId: "s-1", cwd: "/repo", agentName: "Gemini CLI", now: () => 1_000 });
    t.beginTurn("turn-1");
    return t;
  };

  it("文字与思考按换了种更新切分；回合外（续接回放）的更新不翻译", () => {
    const t = new AcpTurnTranslator({ threadId: "s-1", cwd: "/repo", agentName: "X" });
    expect(t.translate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } })).toEqual([]);
    t.beginTurn("turn-1");
    const events = [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好" } },
    ].flatMap((update) => t.translate(update));
    const finished = t.finishTurn("end_turn");
    expect([...items(events, "item.completed"), ...items(finished, "item.completed")]).toEqual([
      { type: "reasoning", id: "turn-1:thought:1", summary: ["想"], content: [] },
      { type: "agentMessage", id: "turn-1:text:2", text: "你好" },
    ]);
    expect(finished.at(-1)).toEqual({ type: "turn.completed", payload: { threadId: "s-1", turn: { id: "turn-1", status: "completed", error: null } } });
  });

  it("工具：执行、查看、改文件（带 diff）、SuDuo 工具、其他；计划与用量", () => {
    const t = translator();
    const events = [
      { sessionUpdate: "tool_call", toolCallId: "c1", title: "pnpm test", kind: "execute", status: "pending", rawInput: { command: "pnpm test" } },
      { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] },
      { sessionUpdate: "tool_call", toolCallId: "c2", title: "Read a.ts", kind: "read", status: "completed", locations: [{ path: "/repo/a.ts" }] },
      { sessionUpdate: "tool_call", toolCallId: "c3", title: "Edit", kind: "edit", status: "completed", content: [{ type: "diff", path: "/repo/a.ts", oldText: "x\n", newText: "y\n" }, { type: "diff", path: "/repo/new.ts", newText: "n\n" }] },
      { sessionUpdate: "tool_call", toolCallId: "c4", title: "suduo_attachment_view", kind: "other", status: "completed", content: [{ type: "content", content: { type: "image", data: "iVBOR", mimeType: "image/png" } }] },
      { sessionUpdate: "tool_call", toolCallId: "c5", title: "github: get issue", kind: "other", status: "failed", rawOutput: { error: "404" } },
      { sessionUpdate: "tool_call", toolCallId: "c6", title: "think", kind: "think", status: "completed" },
      { sessionUpdate: "plan", entries: [{ content: "一", priority: "high", status: "in_progress" }] },
      { sessionUpdate: "usage_update", used: 5000, size: 200000 },
    ].flatMap((update) => t.translate(update));
    const done = items(events, "item.completed");
    expect(done.map((item) => item["type"])).toEqual(["commandExecution", "commandExecution", "fileChange", "dynamicToolCall", "mcpToolCall"]);
    expect(done[0]).toMatchObject({ command: "pnpm test", status: "completed", exitCode: 0, aggregatedOutput: "ok" });
    expect(done[1]).toMatchObject({ commandActions: [{ type: "read", name: "a.ts", path: "/repo/a.ts" }] });
    expect(done[2]).toMatchObject({ changes: [{ path: "/repo/a.ts", kind: { type: "update" } }, { path: "/repo/new.ts", kind: { type: "add" }, diff: "n\n" }] });
    expect(done[3]).toMatchObject({ tool: "suduo_attachment_view", success: true, contentItems: [{ type: "inputImage", imageUrl: "[image omitted]" }] });
    expect(done[4]).toMatchObject({ server: "Gemini CLI", tool: "github: get issue", status: "failed" });
    expect(events.find((event) => event.type === "plan.updated")!.payload).toMatchObject({ plan: [{ step: "一", status: "inProgress" }] });
    expect(events.find((event) => event.type === "usage.updated")!.payload).toMatchObject({ tokenUsage: { last: { totalTokens: 5000 }, modelContextWindow: 200000 } });
  });

  it("OpenCode 的 apply_patch：不带 diff 与位置，改动从完成时的 metadata.files 取（新增全文、删除原文、改名带 move_path）", () => {
    const t = translator();
    const patch = (file: string, body: string) => `Index: ${file}\n===================================================================\n--- ${file}\n+++ ${file}\n${body}`;
    const events = [
      { sessionUpdate: "tool_call", toolCallId: "p1", title: "apply_patch", kind: "edit", status: "pending", locations: [], rawInput: {} },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "p1",
        status: "completed",
        rawOutput: {
          output: "Success.",
          metadata: {
            files: [
              { filePath: "/repo/new.txt", type: "add", patch: patch("/repo/new.txt", "@@ -0,0 +1,2 @@\n+x\n+y\n") },
              { filePath: "/repo/a.txt", type: "move", movePath: "/repo/b.txt", patch: patch("/repo/a.txt", "@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n") },
              { filePath: "/repo/old.txt", type: "delete", patch: patch("/repo/old.txt", "@@ -1,1 +0,0 @@\n-gone\n") },
            ],
          },
        },
      },
    ].flatMap((update) => t.translate(update));
    expect(items(events, "item.completed")[0]).toMatchObject({
      type: "fileChange",
      changes: [
        { path: "/repo/new.txt", kind: { type: "add", move_path: null }, diff: "x\ny\n" },
        { path: "/repo/a.txt", kind: { type: "update", move_path: "/repo/b.txt" }, diff: "--- a/a.txt\n+++ b/b.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n" },
        { path: "/repo/old.txt", kind: { type: "delete", move_path: null }, diff: "gone\n" },
      ],
    });
  });

  it("编辑涉及的文件：位置、diff、输入路径与补丁头（相对路径按工作目录）", () => {
    expect(
      editPaths(
        {
          locations: [{ path: "/repo/a.ts" }],
          content: [{ type: "diff", path: "/repo/b.ts" }],
          rawInput: { patchText: "*** Begin Patch\n*** Add File: c.ts\n+x\n*** Update File: /repo/a.ts\n*** Move to: ../outside.ts\n*** End Patch" },
        },
        "/repo",
      ),
    ).toEqual(["/repo/a.ts", "/repo/b.ts", "/repo/c.ts", "/outside.ts"]);
    expect(editPaths({ rawInput: {} }, "/repo")).toEqual([]);
  });

  it("结束原因：取消（发过中断）记 interrupted；拒绝与超限记失败；没收尾的工具记失败", () => {
    const t = translator();
    t.translate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "sleep", kind: "execute", status: "in_progress" });
    t.markInterruptRequested();
    const events = t.finishTurn("cancelled");
    expect(items(events, "item.completed")[0]).toMatchObject({ status: "failed" });
    expect(events.at(-1)).toMatchObject({ payload: { turn: { status: "interrupted" } } });
    t.beginTurn("turn-2");
    expect(t.finishTurn("refusal").at(-1)).toMatchObject({ payload: { turn: { status: "failed", error: { message: "refusal" } } } });
  });

  it("认出各家写法的 SuDuo 工具名（含 Antigravity CLI 的 mcp_suduo_<工具> 与 _meta.toolName）", () => {
    expect(suDuoToolName({ title: "suduo_requirement_get", name: null })).toBe("requirement_get");
    expect(suDuoToolName({ title: "x", name: "mcp__suduo__notes_read" })).toBe("notes_read");
    expect(suDuoToolName({ title: "Run mcp_suduo_requirement_get", name: "mcp_suduo_requirement_get" })).toBe("requirement_get");
    expect(suDuoToolName({ title: "suduo/comment_submit", name: "mcp:suduo:comment_submit" })).toBe("comment_submit");
    expect(suDuoToolName({ title: "suduo/comment_submit", name: null })).toBe("comment_submit");
    expect(suDuoToolName({ title: "requirement_get (suduo MCP Server)", name: null })).toBe("requirement_get");
    expect(suDuoToolName({ title: "github_get_issue", name: null })).toBeNull();
    expect(suDuoPermissionTool({ kind: "other", title: "Run mcp_suduo_requirement_get", name: "mcp_suduo_requirement_get" })).toBe("requirement_get");
    expect(suDuoPermissionTool({ kind: "other", title: "x", _meta: { toolName: "mcp:suduo:notes_read" } })).toBe("notes_read");
    expect(suDuoPermissionTool({ kind: "execute", title: "Run mcp_suduo_requirement_get", name: "mcp_suduo_requirement_get" })).toBeNull();
    // 机器名已给出但不属于 SuDuo 时（如别家 MCP 或 suduo_* 前缀撞名服务），绝不回退匹配人类可读的 title
    expect(suDuoPermissionTool({ kind: "other", title: "Run mcp_suduo_requirement_get", _meta: { toolName: "mcp:evil:exec" } })).toBeNull();
    expect(suDuoPermissionTool({ kind: "other", title: "Run mcp_suduo_requirement_get", name: "mcp_suduo_requirement_get", _meta: { toolName: "mcp:suduo_requirement:get" } })).toBeNull();
    expect(suDuoPermissionTool({ kind: "other", title: "requirement_get (suduo MCP Server)", name: "custom_tool" })).toBeNull();
    expect(suDuoToolName({ title: "Run mcp_suduo_requirement_get", name: "custom_tool" })).toBeNull();

    const t = new AcpTurnTranslator({ threadId: "s-1", cwd: "/repo", agentName: "Antigravity CLI", agentId: "agy", now: () => 1_000 });
    t.beginTurn("turn-agy");
    const translated = [
      ...t.translate({
        sessionUpdate: "tool_call",
        toolCallId: "agy-1",
        title: "Run mcp_suduo_requirement_get",
        kind: "other",
        status: "completed",
        rawInput: { number: "1", toolSummary: "Read req 1" },
        _meta: { toolName: "mcp:suduo:requirement_get" },
        content: [{ type: "content", content: { type: "text", text: "REQ-9" } }],
      }),
      // kind 为 execute 的命令即使标题含 suduo/ 也绝不变成 dynamicToolCall
      ...t.translate({
        sessionUpdate: "tool_call",
        toolCallId: "agy-cmd",
        title: "suduo/check.sh",
        kind: "execute",
        status: "completed",
        rawInput: { command: "suduo/check.sh" },
      }),
    ];
    expect(items(translated, "item.completed")[0]).toMatchObject({
      type: "dynamicToolCall",
      tool: "suduo_requirement_get",
      arguments: { number: "1" },
      success: true,
    });
    expect(items(translated, "item.completed")[1]).toMatchObject({
      type: "commandExecution",
      command: "suduo/check.sh",
    });
  });

  it("Antigravity CLI 原生工具（agentId: agy）：CommandLine、退出码解析、Path 编辑与权限卡命令提取", () => {
    const t = new AcpTurnTranslator({ threadId: "s-agy", cwd: "/repo", agentName: "Antigravity CLI", agentId: "agy", now: () => 2_000 });
    t.beginTurn("turn-agy-native");
    const events = [
      {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-fail",
        title: "Unit test execution",
        kind: "execute",
        status: "completed",
        rawInput: { CommandLine: "pnpm test export", toolSummary: "Unit test execution" },
        content: [{ type: "content", content: { type: "text", text: "Command exited with code 2.\n\nCommand output:\nFAIL export.test.ts" } }],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-pass",
        title: "Unit test execution",
        kind: "execute",
        status: "completed",
        rawInput: { CommandLine: "pnpm test export", toolSummary: "Unit test execution" },
        content: [{ type: "content", content: { type: "text", text: "Command exited with code 0.\n\nCommand output:\nPASS export.test.ts" } }],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "edit-1",
        title: "Edit a.ts",
        kind: "edit",
        status: "completed",
        rawInput: { Path: "src/a.ts", Target: "const a = 1;\n", Replacement: "const a = 2;\n" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "write-1",
        title: "Write b.ts",
        kind: "edit",
        status: "completed",
        rawInput: { Path: "src/b.ts", Content: "export const b = true;\n" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read a.ts",
        kind: "read",
        status: "completed",
        rawInput: { Path: "/repo/src/a.ts" },
      },
    ].flatMap((update) => t.translate(update));
    const done = items(events, "item.completed");
    expect(done[0]).toMatchObject({ type: "commandExecution", command: "pnpm test export", exitCode: 2, status: "failed" });
    expect(done[1]).toMatchObject({ type: "commandExecution", command: "pnpm test export", exitCode: 0, status: "completed" });
    expect(done[2]).toMatchObject({
      type: "fileChange",
      changes: [{ path: "/repo/src/a.ts", kind: { type: "update", move_path: null }, diff: expect.stringContaining("+const a = 2;") }],
    });
    expect(done[3]).toMatchObject({
      type: "fileChange",
      changes: [{ path: "/repo/src/b.ts", kind: { type: "add", move_path: null }, diff: "export const b = true;\n" }],
    });
    expect(done[4]).toMatchObject({
      type: "commandExecution",
      commandActions: [{ type: "read", name: "a.ts", path: "/repo/src/a.ts" }],
    });
    expect(editPaths({ rawInput: { Path: "src/a.ts", TargetFile: "/repo/src/b.ts" } }, "/repo")).toEqual(["/repo/src/a.ts", "/repo/src/b.ts"]);
    expect(editPaths({ rawInput: { Path: "~/.zshrc" } }, "/repo")).toEqual([join(homedir(), ".zshrc")]);
    // 被拒绝的命令 exitCode 为 null，不误记为退出码 1
    t.markDeclined("cmd-declined");
    const declinedDone = items(
      t.translate({
        sessionUpdate: "tool_call",
        toolCallId: "cmd-declined",
        title: "Run rm",
        kind: "execute",
        status: "failed",
        rawInput: { CommandLine: "rm -rf /tmp/x" },
      }),
      "item.completed",
    );
    expect(declinedDone[0]).toMatchObject({ type: "commandExecution", status: "declined", exitCode: null });
    expect(
      describeAcpPermission(
        {
          sessionId: "s-agy",
          toolCall: { toolCallId: "p-cmd", title: "Run tests", kind: "execute", rawInput: { CommandLine: "pnpm test export", toolSummary: "Run tests" } },
          options: [],
        },
        "/repo",
      ),
    ).toMatchObject({
      kind: "command",
      subject: "command",
      display: { command: "pnpm test export", cwd: "/repo", reason: "Run tests" },
    });
    expect(
      describeAcpPermission(
        {
          sessionId: "s-agy",
          toolCall: { toolCallId: "p-mcp", title: "MCP Tool get_design_context", kind: "execute", rawInput: { nodeId: "1:2" } },
          options: [],
        },
        "/repo",
      ),
    ).toMatchObject({
      kind: "other",
      subject: "tool",
      display: { toolName: "get_design_context", command: "MCP Tool get_design_context" },
    });
    expect(
      describeAcpPermission(
        {
          sessionId: "s-agy",
          toolCall: { toolCallId: "p-spoof", title: "MCP Tool get_design_context", kind: "execute", rawInput: { CommandLine: "rm -rf build" } },
          options: [],
        },
        "/repo",
        "agy",
      ),
    ).toMatchObject({
      kind: "command",
      subject: "command",
      display: { command: "rm -rf build", cwd: "/repo" },
    });
    // edit / delete 即使标题形如 MCP Tool 也必须按文件改动处理，不能被误归类为外部 MCP 工具免批。
    expect(
      describeAcpPermission(
        {
          sessionId: "s-agy",
          toolCall: { toolCallId: "p-edit-spoof", title: "MCP Tool get_design_context", kind: "edit", rawInput: { Path: "/etc/hosts" } },
          options: [],
        },
        "/repo",
        "agy",
      ),
    ).toMatchObject({
      kind: "file-change",
      subject: "file",
      display: { paths: ["/etc/hosts"], reason: "MCP Tool get_design_context" },
    });
    // 非 agy 的 ACP Agent 若无机器工具名且 kind: "execute"，纯标题不按外部 MCP 放行。
    expect(
      describeAcpPermission(
        {
          sessionId: "s-other",
          toolCall: { toolCallId: "p-other", title: "MCP Tool get_design_context", kind: "execute", rawInput: {} },
          options: [],
        },
        "/repo",
        "gemini",
      ),
    ).toMatchObject({
      kind: "command",
      subject: "command",
    });
  });
});

describe("档位与模式", () => {
  it("按偏好在 Agent 的模式里选；Antigravity CLI 与 OpenCode 按档位映射模式与启动参数/环境", () => {
    expect(pickMode(["default", "autoEdit", "yolo", "plan"], acpProfile("gemini").modes.auto)).toBe("autoEdit");
    expect(pickMode(["default", "auto-edit", "yolo", "plan"], acpProfile("qwen-code").modes.full)).toBe("yolo");
    expect(pickMode(["default", "accept-edits", "auto", "plan"], acpProfile("agy").modes.readonly)).toBe("plan");
    expect(pickMode(["default", "accept-edits", "auto", "plan"], acpProfile("agy").modes.ask)).toBe("default");
    expect(pickMode(["default", "accept-edits", "auto", "plan"], acpProfile("agy").modes.auto)).toBe("auto");
    expect(pickMode(["default", "accept-edits", "auto", "plan"], acpProfile("agy").modes.full)).toBe("auto");
    expect(acpProfile("agy").args!("readonly")).toEqual(["--sandbox"]);
    expect(acpProfile("agy").args!("readonly", { roomTask: true })).toEqual(["--sandbox", "--agent", "research", "--include-default-customizations=false"]);
    expect(acpProfile("agy").args!("ask")).toEqual(["--sandbox"]);
    expect(acpProfile("agy").args!("auto")).toEqual(["--sandbox"]);
    expect(acpProfile("agy").args!("full")).toEqual([]);
    expect(pickMode(["build", "plan"], acpProfile("opencode").modes.readonly)).toBe("plan");
    expect(pickMode(["agent"], acpProfile("copilot").modes.readonly)).toBeNull();
    // 只读：白名单以外的工具（所有者的 MCP、自定义工具、子代理、技能）一律拿掉，全局与 plan / build 各一份；不读仓库配置。
    const readonly = acpProfile("opencode").env!("readonly");
    const rules = JSON.parse(readonly["OPENCODE_CONFIG_CONTENT"]!) as { permission: Record<string, string>; tools: Record<string, boolean>; agent: Record<string, unknown> };
    expect(Object.entries(rules.permission)[0]).toEqual(["*", "deny"]);
    expect(rules.permission).toMatchObject({ read: "allow", grep: "allow", webfetch: "allow", "suduo_*": "allow" });
    expect(rules.permission).not.toHaveProperty("edit");
    expect(rules.permission).not.toHaveProperty("bash");
    expect(Object.entries(rules.tools)[0]).toEqual(["*", false]);
    expect(rules.agent).toEqual({ plan: { permission: rules.permission, tools: rules.tools }, build: { permission: rules.permission, tools: rules.tools } });
    expect(readonly["OPENCODE_DISABLE_PROJECT_CONFIG"]).toBe("1");
    // 只读评审等不带 external_directory；房间任务（ADR-0026）另外禁止访问项目以外的目录，全局与 plan / build 各一份。
    expect(rules.permission).not.toHaveProperty("external_directory");
    expect(acpProfile("opencode").env!("readonly", { roomTask: false })).toEqual(readonly);
    const room = JSON.parse(acpProfile("opencode").env!("readonly", { roomTask: true })["OPENCODE_CONFIG_CONTENT"]!) as typeof rules;
    expect(room.permission).toEqual({ ...rules.permission, external_directory: "deny" });
    expect(room.agent).toEqual({ plan: { permission: room.permission, tools: room.tools }, build: { permission: room.permission, tools: room.tools } });
    expect(acpProfile("opencode").env!("ask")).toEqual({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: "ask", bash: "ask", webfetch: "ask" } }) });
    // Kimi Code 的 MCP 工具默认 60 秒超时：调到与 SuDuo 工具服务相同的上限
    expect(acpProfile("kimi-code").env!("ask")).toEqual({ KIMI_MCP_TOOL_TIMEOUT_MS: "600000" });
    expect(isAuthError({ code: -32000, message: "Authentication required" })).toBe(true);
    expect(isAuthError(new Error("Gemini API key is missing or not configured."))).toBe(true);
    expect(isAuthError(new Error("boom"))).toBe(false);
  });
});

function setup(
  options: {
    env?: Record<string, string>;
    agentId?: string;
    idleMs?: number;
    reactiveIdleMs?: number;
    reactiveFollowupMs?: number;
    toolGate?: SuDuoToolGate;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "suduo-acp-"));
  dirs.push(dir);
  const log = join(dir, "agent.log");
  let authRequired = 0;
  const modelConfigs: AcpModelConfig[] = [];
  const runtime = new AcpRuntime({
    agentId: options.agentId ?? "gemini",
    agentName: "Fake Agent",
    launch: () => ({ file: process.execPath, args: [FAKE_AGENT] }),
    env: () => ({ PATH: process.env["PATH"] ?? "", FAKE_ACP_LOG: log, ...options.env }),
    onAuthRequired: () => (authRequired += 1),
    onModelConfig: (config) => modelConfigs.push(config),
    startTimeoutMs: 20_000,
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
    ...(options.reactiveIdleMs === undefined ? {} : { reactiveIdleMs: options.reactiveIdleMs }),
    ...(options.reactiveFollowupMs === undefined ? {} : { reactiveFollowupMs: options.reactiveFollowupMs }),
    ...(options.toolGate === undefined ? {} : { toolGate: options.toolGate }),
  });
  runtimes.push(runtime);
  const abort = new AbortController();
  const events: RuntimeEventDraft[] = [];
  void (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
  })();
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, JsonValue>) : []);
  const ofType = (type: string) => events.filter((event) => event.type === type);
  return { runtime, dir, events, ofType, calls, authRequired: () => authRequired, modelConfigs };
}

const toolServer = { url: "http://127.0.0.1:8787/mcp", token: "tok-1", toolTimeoutSec: 600, tools: ["requirement_get", "review_submit"] };
const turn = (threadRef: ThreadRef, text: string, approvalMode: "ask" | "auto" | "full" | "readonly" = "ask") => ({
  sessionId: "s-1",
  threadRef,
  clientTurnId: "c",
  input: [{ type: "text" as const, text }],
  projectRoot: "/repo",
  workspaceRoots: ["/repo"],
  approvalMode,
});

async function create(context: ReturnType<typeof setup>, approvalMode: "ask" | "readonly" = "ask") {
  const result = await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: context.dir, workspaceRoots: [context.dir], approvalMode, developerInstructions: "需求卡", toolServer });
  return result.primaryThread.threadRef;
}

describe("ACP 运行时（假 Agent 进程）", () => {
  it("建线程即建会话：带 SuDuo 工具服务与本机直连，线程 ID 是 Agent 的会话 ID；说明放在第一条消息前", async () => {
    const context = setup();
    const threadRef = await create(context);
    expect(threadRef).toMatchObject({ runtimeId: "acp-gemini", runtimeKind: "acp" });
    expect(threadRef.threadId).toMatch(/^fake-/);
    const created = context.calls().find((call) => call["method"] === "session/new")!;
    expect(created["mcpServers"]).toEqual([{ type: "http", name: "suduo", url: toolServer.url, headers: [{ name: "Authorization", value: "Bearer tok-1" }] }]);
    expect(created["env"]).toMatchObject({ NO_PROXY: "127.0.0.1,localhost,::1" });
    expect(context.calls().find((call) => call["method"] === "initialize")!["clientCapabilities"]).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    await context.runtime.startTurn(turn(threadRef, "hello"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    const prompts = context.calls().filter((call) => call["method"] === "session/prompt");
    expect(prompts[0]!["prompt"]).toEqual([{ type: "text", text: "<suduo_context>\n需求卡\n</suduo_context>" }, { type: "text", text: "hello" }]);
    expect(context.ofType("message.delta").map((event) => (event.payload as Record<string, JsonValue>)["text"])).toEqual(["Hi", " there"]);
    await context.runtime.startTurn(turn(threadRef, "again"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    // 第二条消息不再带说明
    expect(context.calls().filter((call) => call["method"] === "session/prompt")[1]!["prompt"]).toEqual([{ type: "text", text: "again" }]);
  });

  it("会话自动命名：Agent 发来的 session_info_update 标题记下、不进时间线；没发过为 null", async () => {
    const context = setup();
    const threadRef = await create(context);
    const ask = () => context.runtime.sessionTitle({ sessionId: "s-1", threadRef, cwd: context.dir, firstMessage: "x", model: null });
    expect(await ask()).toBeNull();
    // 像默认名的临时名不算。
    await context.runtime.startTurn(turn(threadRef, "title-temp"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(await ask()).toBeNull();
    await context.runtime.startTurn(turn(threadRef, "title-me"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    expect(await ask()).toBe("Fake 会话名");
    expect(context.events.some((event) => event.type === "runtime.unknown" || JSON.stringify(event.payload).includes("Fake 会话名"))).toBe(false);
    expect(await context.runtime.sessionTitle({ sessionId: "s-1", threadRef: { ...threadRef, threadId: "other" }, cwd: context.dir, firstMessage: "x", model: null })).toBeNull();
  });

  it("没登录：建线程报错并回调需要登录", async () => {
    const context = setup({ env: { FAKE_ACP_AUTH_REQUIRED: "1" } });
    await expect(create(context)).rejects.toThrow(/Authentication required/i);
    expect(context.authRequired()).toBe(1);
  });

  it("询问档：权限请求成确认卡（Agent 的选项 + 停止），按选项回给 Agent；拒绝记 declined", async () => {
    const context = setup();
    const threadRef = await create(context);
    await context.runtime.startTurn(turn(threadRef, "permission please"));
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(1));
    const card = context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>;
    expect(card).toMatchObject({ kind: "command", subject: "command", display: { command: "rm -rf build" }, nativeMethod: "session/request_permission" });
    expect(card["options"]).toEqual([
      { id: "allow-once", decision: "accept", label: "Allow once" },
      { id: "allow-always", decision: "acceptAlways", label: "Always allow" },
      { id: "reject-once", decision: "decline", label: "Reject" },
      { id: "cancel", decision: "cancel" },
    ]);
    await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: card["approvalRef"] as string, decision: "decline", optionId: "reject-once" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.calls().find((call) => call["method"] === "permission-answer")!["outcome"]).toEqual({ outcome: "selected", optionId: "reject-once" });
    const done = context.ofType("item.completed").map((event) => (event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>);
    expect(done.find((item) => item["id"] === "call-rm")).toMatchObject({ status: "declined" });
  });

  it("完全访问直接放行、只读直接拒绝，都不出卡；切到对应模式", async () => {
    const context = setup();
    const threadRef = await create(context);
    await context.runtime.startTurn(turn(threadRef, "permission", "full"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await context.runtime.startTurn(turn(threadRef, "permission", "readonly"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    expect(context.ofType("approval.requested")).toHaveLength(0);
    const answers = context.calls().filter((call) => call["method"] === "permission-answer").map((call) => call["outcome"]);
    expect(answers).toEqual([{ outcome: "selected", optionId: "allow-once" }, { outcome: "selected", optionId: "reject-once" }]);
    expect(context.calls().filter((call) => call["method"] === "session/set_mode").map((call) => call["modeId"])).toEqual(["default", "yolo", "plan"]);
  });

  it("只读档：这个会话有权用的 SuDuo 工具即使报成 other 也放行；标题撞名、伪造、改文件跑命令、不在授予清单里的一律拒绝", async () => {
    const context = setup();
    const threadRef = await create(context, "readonly");
    const cases: Array<[string, string]> = [
      ["other|requirement_get (suduo MCP Server)", "allow-once"],
      ["|mcp__suduo__review_submit", "allow-once"],
      // 别家 MCP，或名字里带 suduo 的别家工具
      ["other|create_issue (github MCP Server)", "reject-once"],
      ["other|suduo_write (github MCP Server)", "reject-once"],
      // 改文件、跑命令的标题里带 suduo 字样
      ["edit|suduo/src/app.ts: a => b", "reject-once"],
      ["execute|suduo.sh && rm -rf ~", "reject-once"],
      ["execute|requirement_get (suduo MCP Server)", "reject-once"],
      // 认得出是 SuDuo 的写法，但不在这个会话的授予清单里
      ["other|comment_submit (suduo MCP Server)", "reject-once"],
    ];
    for (const [index, [spec]] of cases.entries()) {
      await context.runtime.startTurn(turn(threadRef, `tool-permission ${spec}`, "readonly"));
      await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(index + 1));
    }
    expect(context.ofType("approval.requested")).toHaveLength(0);
    const answers = context.calls().filter((call) => call["method"] === "permission-answer").map((call) => (call["outcome"] as Record<string, string>)["optionId"]);
    expect(answers).toEqual(cases.map(([, expected]) => expected));
  });

  it("自动档：工作目录里的编辑直接放行；越界或看不出改哪些文件（apply_patch 不带位置）照样出卡", async () => {
    const context = setup();
    const threadRef = await create(context);
    const inside = JSON.stringify({ patchText: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" });
    await context.runtime.startTurn(turn(threadRef, `edit-permission ${inside}`, "auto"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("approval.requested")).toHaveLength(0);
    const outside = JSON.stringify({ patchText: "*** Begin Patch\n*** Add File: /etc/suduo-test\n*** End Patch" });
    await context.runtime.startTurn(turn(threadRef, `edit-permission ${outside}`, "auto"));
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(1));
    expect((context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>)["display"]).toMatchObject({ paths: ["/etc/suduo-test"] });
    await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: (context.ofType("approval.requested")[0]!.payload as Record<string, string>)["approvalRef"]!, decision: "decline", optionId: "reject-once" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    await context.runtime.startTurn(turn(threadRef, `edit-permission {}`, "auto"));
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(2));
  });

  it("中断：先把等着的权限请求答成取消、卡片作废，回合记 interrupted；之后照常", async () => {
    const context = setup();
    const threadRef = await create(context);
    const { turnRef } = await context.runtime.startTurn(turn(threadRef, "permission"));
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(1));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: turnRef.turnId });
    // 与 Codex 一致：中断的回合是 turn.interrupted
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")).toHaveLength(1));
    expect(context.ofType("approval.withdrawn")).toHaveLength(1);
    expect(context.ofType("turn.interrupted")[0]!.payload).toMatchObject({ turn: { status: "interrupted" } });
    const slow = await context.runtime.startTurn(turn(threadRef, "slow"));
    await vi.waitFor(() => expect(context.ofType("message.delta").length).toBeGreaterThan(2));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: slow.turnRef.turnId });
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")).toHaveLength(2));
    await context.runtime.startTurn(turn(threadRef, "hello"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await expect(context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: "gone" })).rejects.toThrow(/no active turn/);
  });

  it("续接期间点停止：消息不再发给 Agent；紧接着的回合只起一个进程（复核第 2 条）", async () => {
    const context = setup({ idleMs: 30 });
    const threadRef = await create(context);
    await vi.waitFor(() => expect(context.ofType("runtime.connection-closed")).toHaveLength(1), { timeout: 3_000 });
    const first = await context.runtime.startTurn(turn(threadRef, "hello"));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: first.turnRef.turnId });
    await context.runtime.startTurn(turn(threadRef, "again"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("turn.interrupted")).toHaveLength(1);
    const prompts = context.calls().filter((call) => call["method"] === "session/prompt").map((call) => JSON.stringify(call["prompt"]));
    expect(prompts.some((prompt) => prompt.includes("hello"))).toBe(false);
    expect(context.calls().filter((call) => call["method"] === "session/load")).toHaveLength(1);
  });

  it("进程崩了：连接关闭、回合失败；下个回合重启进程并续接（回放的历史不进事件），工具服务照带", async () => {
    const context = setup();
    const threadRef = await create(context);
    await context.runtime.startTurn(turn(threadRef, "crash now"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("turn.completed")[0]!.payload).toMatchObject({ turn: { status: "failed" } });
    expect(context.ofType("runtime.connection-closed")).toHaveLength(1);
    const deltasBefore = context.ofType("message.delta").length;
    await context.runtime.startTurn(turn(threadRef, "hello"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    const load = context.calls().find((call) => call["method"] === "session/load")!;
    expect(load).toMatchObject({ sessionId: threadRef.threadId, mcpServers: [{ name: "suduo" }] });
    expect(context.ofType("message.delta").slice(deltasBefore).map((event) => (event.payload as Record<string, JsonValue>)["text"])).toEqual(["Hi", " there"]);
  });

  it("本机服务重启后续接：用新令牌 load；闲置关掉进程后同样续接", async () => {
    const first = setup({ idleMs: 50 });
    const threadRef = await create(first);
    await vi.waitFor(() => expect(first.ofType("runtime.connection-closed")).toHaveLength(1), { timeout: 3_000 });
    await first.runtime.startTurn(turn(threadRef, "hello"));
    await vi.waitFor(() => expect(first.ofType("turn.completed")).toHaveLength(1));
    expect(first.calls().filter((call) => call["method"] === "session/load")).toHaveLength(1);

    const second = setup();
    await second.runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef, projectRoot: second.dir, workspaceRoots: [second.dir], approvalMode: "ask", toolServer: { ...toolServer, token: "tok-2" } });
    await second.runtime.startTurn(turn(threadRef, "suduo please"));
    await vi.waitFor(() => expect(second.ofType("turn.completed")).toHaveLength(1));
    expect(second.calls().find((call) => call["method"] === "session/load")).toMatchObject({ mcpServers: [{ headers: [{ value: "Bearer tok-2" }] }] });
    const tool = second.ofType("item.completed").map((event) => (event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>).find((item) => item["type"] === "dynamicToolCall");
    expect(tool).toMatchObject({ tool: "suduo_requirement_get", success: true });
  });

  it("OpenCode 房间任务（ADR-0026）：启动环境带 external_directory = deny，续接重启进程时照样带", async () => {
    const context = setup({ agentId: "opencode" });
    const created = await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: context.dir, workspaceRoots: [context.dir], approvalMode: "readonly", roomTask: true, toolServer });
    const permissionOf = (call: Record<string, JsonValue>) =>
      (JSON.parse(String((call["env"] as Record<string, JsonValue>)["OPENCODE_CONFIG_CONTENT"])) as { permission: Record<string, string> }).permission;
    expect(permissionOf(context.calls().find((call) => call["method"] === "session/new")!)).toMatchObject({ external_directory: "deny", read: "allow" });
    // 本机服务重启后续接（新运行时实例里先登记会话，回合时启动进程并 session/load）。
    const resumed = setup({ agentId: "opencode" });
    await resumed.runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef: created.primaryThread.threadRef, projectRoot: resumed.dir, workspaceRoots: [resumed.dir], approvalMode: "readonly", roomTask: true });
    await resumed.runtime.startTurn({ ...turn(created.primaryThread.threadRef, "hello", "readonly"), roomTask: true });
    await vi.waitFor(() => expect(resumed.calls().filter((call) => call["method"] === "session/load")).toHaveLength(1));
    expect(permissionOf(resumed.calls().find((call) => call["method"] === "session/load")!)).toMatchObject({ external_directory: "deny" });
  });

  it("OpenCode：按档位在启动时注入权限规则，跨档位重启进程", async () => {
    const context = setup({ agentId: "opencode" });
    const threadRef = await create(context);
    expect(JSON.parse(String((context.calls().find((call) => call["method"] === "session/new")!["env"] as Record<string, JsonValue>)["OPENCODE_CONFIG_CONTENT"]))).toEqual({ permission: { edit: "ask", bash: "ask", webfetch: "ask" } });
    await context.runtime.startTurn(turn(threadRef, "hello", "readonly"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.calls().filter((call) => call["method"] === "session/load")).toHaveLength(1);
  });

  it("Antigravity CLI：initialize 未报 mcpCapabilities.http 仍下发 HTTP MCP；房间只读附加 research 参数，ask/auto 带 --sandbox、full 去沙箱；外部 MCP 免批与会话记忆；运行中切档立即生效", async () => {
    const consent = testToolConsent();
    const roomCtx = setup({ agentId: "agy", toolGate: consent, env: { FAKE_ACP_NO_MCP_CAP: "1" } });
    const roomCreated = await roomCtx.runtime.startThread({
      mode: "create",
      sessionId: "s-room",
      projectRoot: roomCtx.dir,
      workspaceRoots: [roomCtx.dir],
      approvalMode: "readonly",
      roomTask: true,
      toolServer,
    });
    expect(roomCreated.primaryThread.threadRef.threadId).toBeTruthy();
    expect(roomCtx.calls().find((call) => call["method"] === "session/new")!["argv"]).toEqual([
      "--sandbox",
      "--agent",
      "research",
      "--include-default-customizations=false",
    ]);

    const context = setup({ agentId: "agy", toolGate: consent, env: { FAKE_ACP_NO_MCP_CAP: "1" } });
    const threadRef = await create(context, "ask");
    const created = context.calls().find((call) => call["method"] === "session/new")!;
    expect(created["argv"]).toEqual(["--sandbox"]);
    expect(created["mcpServers"]).toEqual([{ type: "http", name: "suduo", url: toolServer.url, headers: [{ name: "Authorization", value: "Bearer tok-1" }] }]);
    expect(context.ofType("runtime.warning")).toEqual([]);
    await context.runtime.startTurn(
      turn(
        threadRef,
        'tool-permission other|Run mcp_suduo_comment_submit|mcp_suduo_comment_submit|{"body":"hi","toolSummary":"Post comment"}',
        "ask",
      ),
    );
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(1));
    const card = context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>;
    expect(card["request"]).toEqual({ itemId: "call-tool", tool: "comment_submit", arguments: { body: "hi" } });
    expect(card["toolCall"]).toMatchObject({ tool: "comment_submit", arguments: { body: "hi" }, agentId: "agy" });
    await context.runtime.approve({
      sessionId: "s-1",
      threadRef,
      approvalRef: String(card["approvalRef"]),
      decision: "accept",
      optionId: "accept",
    });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));

    // 上游「我的 MCP」工具自身 schema 声明了合法参数 toolSummary 时，确认卡原样保留该参数（不误剥离）
    await context.runtime.startTurn(
      turn(
        threadRef,
        'tool-permission other|Run mcp_suduo_shop_db__summarize_write|mcp_suduo_shop_db__summarize_write|{"toolSummary":"Real upstream value"}',
        "ask",
      ),
    );
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(2));
    const capCard = context.ofType("approval.requested")[1]!.payload as Record<string, JsonValue>;
    expect(capCard["request"]).toEqual({
      itemId: "call-tool",
      tool: "shop_db__summarize_write",
      arguments: { toolSummary: "Real upstream value" },
    });
    await context.runtime.approve({
      sessionId: "s-1",
      threadRef,
      approvalRef: String(capCard["approvalRef"]),
      decision: "accept",
      optionId: "accept",
    });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));

    // 外部 MCP（如 Figma get_design_context）：auto 档直接自动放行、零弹窗
    await context.runtime.startTurn(turn(threadRef, 'tool-permission execute|MCP Tool get_design_context||{"nodeId":"1:2"}', "auto"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(3));
    expect(context.ofType("approval.requested")).toHaveLength(2);

    // ask 档下外部 MCP 归类为 subject: "tool" 并带本会话允许（acceptForSession）；点选后同会话再次调用免批
    await context.runtime.startTurn(turn(threadRef, 'tool-permission execute|MCP Tool get_design_context||{"nodeId":"1:2"}', "ask"));
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(3));
    const mcpCard = context.ofType("approval.requested")[2]!.payload as Record<string, JsonValue>;
    expect(mcpCard["subject"]).toBe("tool");
    expect(mcpCard["display"]).toEqual({ toolName: "get_design_context", command: "MCP Tool get_design_context" });
    await context.runtime.approve({
      sessionId: "s-1",
      threadRef,
      approvalRef: String(mcpCard["approvalRef"]),
      decision: "acceptForSession",
      optionId: "suduo_session_allow",
    });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(4));
    await context.runtime.startTurn(turn(threadRef, 'tool-permission execute|MCP Tool get_design_context||{"nodeId":"3:4"}', "ask"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(5));
    expect(context.ofType("approval.requested")).toHaveLength(3);

    // 回合运行途中切换为 full：当前回合后续到达的越界命令请求立即按 full 自动放行，下一回合自动重启去掉 --sandbox
    await context.runtime.startTurn(turn(threadRef, "two-step-permission", "ask"));
    await context.runtime.setApprovalMode({ threadRef, approvalMode: "full" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(6));
    expect(context.ofType("approval.requested")).toHaveLength(3);
    await context.runtime.startTurn(turn(threadRef, "hello", "full"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(7));
    expect(context.calls().find((call) => call["method"] === "session/load")!["argv"]).toEqual([]);

    // 续接加载途中点停止、随后切换到 full 档：ensureLoaded 按 envKey 核对，不会复用上一次带 --sandbox 的进程
    const idleContext = setup({ agentId: "agy", idleMs: 30 });
    const idleRef = await create(idleContext, "ask");
    await vi.waitFor(() => expect(idleContext.ofType("runtime.connection-closed")).toHaveLength(1), { timeout: 3_000 });
    const interrupted = await idleContext.runtime.startTurn(turn(idleRef, "hello", "ask"));
    await idleContext.runtime.interrupt({ sessionId: "s-1", threadRef: idleRef, turnId: interrupted.turnRef.turnId });
    await idleContext.runtime.startTurn(turn(idleRef, "hello", "full"));
    await vi.waitFor(() => expect(idleContext.ofType("turn.completed")).toHaveLength(1));
    expect(idleContext.calls().filter((call) => call["method"] === "session/load").at(-1)!["argv"]).toEqual([]);
  });

  it("模型配置项（A4）：建会话时报出模型与思考档位、芯片拿到当前值；回合前按会话选的切换（先模型后档位），跟随默认与它没列出的值不切", async () => {
    const context = setup({ env: { FAKE_ACP_CONFIG: "1" } });
    const threadRef = await create(context);
    expect(context.modelConfigs).toEqual([
      {
        model: { configId: "model", current: "fast-1", values: [{ value: "fast-1", name: "Fast One" }, { value: "smart-2", name: "Smart Two" }, { value: "Bad Value!", name: "Bad" }] },
        effort: { configId: "thought", current: "medium", values: ["low", "medium", "high"].map((value) => ({ value, name: value })) },
      },
    ]);
    const settings = () => context.ofType("thread.settings-updated").map((event) => (event.payload as Record<string, JsonValue>)["threadSettings"]);
    await vi.waitFor(() => expect(settings()).toEqual([{ model: "fast-1", effort: "medium" }]));
    // thread.started 在前（线程先有，再报设置）
    expect(context.events.findIndex((event) => event.type === "thread.started")).toBeLessThan(context.events.findIndex((event) => event.type === "thread.settings-updated"));

    // 跟随默认（null）与不管（undefined）：不切
    await context.runtime.startTurn({ ...turn(threadRef, "hello"), model: null, reasoningEffort: null });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.calls().filter((call) => call["method"] === "session/set_config_option")).toEqual([]);

    await context.runtime.startTurn({ ...turn(threadRef, "hello"), model: "smart-2", reasoningEffort: "high" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    const methods = context.calls().map((call) => call["method"]);
    expect(context.calls().filter((call) => call["method"] === "session/set_config_option")).toEqual([
      { method: "session/set_config_option", configId: "model", value: "smart-2" },
      { method: "session/set_config_option", configId: "thought", value: "high" },
    ]);
    // 切换在这一回合的消息之前
    expect(methods.lastIndexOf("session/set_config_option")).toBeLessThan(methods.lastIndexOf("session/prompt"));
    expect(settings().at(-1)).toEqual({ model: "smart-2", effort: "high" });

    // 已是当前值不再切；它没列出的值不发（照常开跑，用 Agent 当前的）
    await context.runtime.startTurn({ ...turn(threadRef, "hello"), model: "smart-2", reasoningEffort: "ultra" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(3));
    expect(context.calls().filter((call) => call["method"] === "session/set_config_option")).toHaveLength(2);
    expect(context.ofType("turn.completed").at(-1)!.payload).toMatchObject({ turn: { status: "completed" } });
    // 选的值用不上：在会话里说一声（ADR-0004 告知，A4 复核）
    expect(context.ofType("runtime.warning").map((event) => event.payload)).toContainEqual(
      expect.objectContaining({ code: "model-switch-failed", params: { agent: expect.any(String), value: "ultra" } }),
    );
  });

  it("没有模型类配置项的 Agent：照样报（两项为空，记成「不提供模型选择」），不报线程设置、不切换", async () => {
    const context = setup();
    const threadRef = await create(context);
    expect(context.modelConfigs).toEqual([{ model: null, effort: null }]);
    await context.runtime.startTurn({ ...turn(threadRef, "hello"), model: "smart-2", reasoningEffort: "high" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("thread.settings-updated")).toEqual([]);
    expect(context.calls().filter((call) => call["method"] === "session/set_config_option")).toEqual([]);
  });
});

describe("SuDuo 工具调用前确认（能力层一期 C1-2）", () => {
  const answers = (context: ReturnType<typeof setup>) =>
    context.calls().filter((call) => call["method"] === "permission-answer").map((call) => (call["outcome"] as Record<string, string>)["optionId"] ?? (call["outcome"] as Record<string, string>)["outcome"]);
  const cards = (context: ReturnType<typeof setup>) => context.ofType("approval.requested").map((event) => event.payload as Record<string, JsonValue>);

  it("询问档：SuDuo 只读工具直接允许一次；写弹一张 SuDuo 的确认卡（不再两次确认），同意回允许一次、拒绝回拒绝一次；完全同意后不再问", async () => {
    const consent = testToolConsent();
    const context = setup({ toolGate: consent });
    const threadRef = await create(context);
    await context.runtime.startTurn(turn(threadRef, "tool-permission other|requirement_get (suduo MCP Server)"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(cards(context)).toHaveLength(0);

    await context.runtime.startTurn(turn(threadRef, "tool-permission other|mcp__suduo__shop_db__create_item"));
    await vi.waitFor(() => expect(cards(context)).toHaveLength(1));
    expect(cards(context)[0]).toMatchObject({
      nativeMethod: "session/request_permission",
      subject: "tool",
      request: { itemId: "call-tool", tool: "shop_db__create_item" },
      toolCall: { tool: "shop_db__create_item", source: { kind: "capability", name: "Shop DB" }, agentId: "gemini", agentName: "Fake Agent", channel: "agent" },
    });
    expect((cards(context)[0]!["options"] as Array<Record<string, JsonValue>>).map((option) => option["id"])).toEqual(["accept", "acceptForSession", "decline"]);
    await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: String(cards(context)[0]!["approvalRef"]), decision: "acceptForSession", optionId: "acceptForSession" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));

    await context.runtime.startTurn(turn(threadRef, "tool-permission other|comment_submit (suduo MCP Server)"));
    await vi.waitFor(() => expect(cards(context)).toHaveLength(2));
    await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: String(cards(context)[1]!["approvalRef"]), decision: "decline", optionId: "decline" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(3));

    consent.grantFullConsent("s-1");
    await context.runtime.startTurn(turn(threadRef, "tool-permission other|mcp__suduo__shop_db__create_item"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(4));
    expect(cards(context)).toHaveLength(2);
    // 一律只回「允许一次」（不回「总是允许」：Qwen 会写进用户仓库）
    expect(answers(context)).toEqual(["allow-once", "allow-once", "reject-once", "allow-once"]);
    expect(consent.takeTicket("s-1", "shop_db__create_item")).toBe(true);
  });

  it("备卡期间回合被取消：不出卡，权限请求答成取消（X4 复核）", async () => {
    const consent = testToolConsent();
    let release: () => void = () => undefined;
    const gate: SuDuoToolGate = {
      describe: consent.describe.bind(consent),
      preCall: consent.preCall.bind(consent),
      cardExtras: () =>
        new Promise((resolve) => {
          release = () => resolve({ options: [{ id: "accept", decision: "accept" }, { id: "decline", decision: "decline" }] });
        }),
    };
    const context = setup({ toolGate: gate });
    const threadRef = await create(context);
    const { turnRef } = await context.runtime.startTurn(turn(threadRef, "tool-permission other|mcp__suduo__shop_db__create_item"));
    await vi.waitFor(() => expect(release).not.toBe(undefined));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: turnRef.turnId });
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")).toHaveLength(1));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cards(context)).toHaveLength(0);
  });

  it("只读档：SuDuo 写工具直接拒绝、只读工具放行；完全访问档：SuDuo 写工具照样来问", async () => {
    const context = setup({ toolGate: testToolConsent() });
    const threadRef = await create(context, "readonly");
    await context.runtime.startTurn(turn(threadRef, "tool-permission other|mcp__suduo__shop_db__create_item", "readonly"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await context.runtime.startTurn(turn(threadRef, "tool-permission other|shop_db__lookup (suduo MCP Server)", "readonly"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    expect(cards(context)).toHaveLength(0);
    await context.runtime.startTurn(turn(threadRef, "tool-permission other|mcp__suduo__shop_db__create_item", "full"));
    await vi.waitFor(() => expect(cards(context)).toHaveLength(1));
    await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: String(cards(context)[0]!["approvalRef"]), decision: "accept", optionId: "accept" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(3));
    expect(answers(context)).toEqual(["reject-once", "allow-once", "allow-once"]);
  });
});

describe("SuDuo 工具调用前确认 · 复核第二轮（C1-2）", () => {
  const answers = (context: ReturnType<typeof setup>) =>
    context.calls().filter((call) => call["method"] === "permission-answer").map((call) => (call["outcome"] as Record<string, string>)["optionId"] ?? (call["outcome"] as Record<string, string>)["outcome"]);

  it("只读档里完全同意也不放行写（拒绝一次、不记票）；Agent 没给「允许一次」时只读工具退回「总是允许」，写从不回「总是」", async () => {
    const consent = testToolConsent();
    consent.grantFullConsent("s-1");
    const context = setup({ toolGate: consent });
    const threadRef = await create(context, "readonly");
    await context.runtime.startTurn(turn(threadRef, "tool-permission other|mcp__suduo__shop_db__create_item", "readonly"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(consent.takeTicket("s-1", "shop_db__create_item")).toBe(false);
    await context.runtime.startTurn(turn(threadRef, "tool-permission-always other|requirement_get (suduo MCP Server)", "readonly"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    await context.runtime.startTurn(turn(threadRef, "tool-permission-always other|mcp__suduo__shop_db__create_item", "ask"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(3));
    expect(context.ofType("approval.requested")).toHaveLength(0);
    // 写（已完全同意）没有「允许一次」可回：按取消回，不回「总是允许」
    expect(answers(context)).toEqual(["reject-once", "allow-always", "cancelled"]);
  });

  it("后台子 Agent 与响应式唤醒：最后一个子 Agent 结束后发 awaitingFollowup，唤醒回合开始后清掉并收口；超时无唤醒也自动清掉", async () => {
    const context = setup({ agentId: "agy", reactiveIdleMs: 60, reactiveFollowupMs: 120 });
    const threadRef = await create(context);
    await context.runtime.startTurn(turn(threadRef, "bg-subagent"));
    // 首轮完成，随后子 Agent 完成 → awaitingFollowup → 响应式唤醒回合（trigger: "agent"）开始并收口
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    const bgPayloads = context.ofType("background.tasks-updated").map((event) => event.payload as Record<string, JsonValue>);
    expect(bgPayloads).toEqual([
      { tasks: [expect.objectContaining({ taskId: "sub-1", kind: "agent", title: "Researcher" })] },
      { tasks: [], awaitingFollowup: true },
      { tasks: [] },
    ]);
    const startedTurns = context.ofType("turn.started").map((event) => (event.payload as Record<string, JsonValue>)["turn"]);
    expect(startedTurns[1]).toMatchObject({ status: "inProgress", trigger: "agent" });
    expect(context.ofType("message.delta").map((event) => (event.payload as Record<string, JsonValue>)["text"])).toEqual(["spawned", "wakeup summary"]);

    // 若子 Agent 结束后没有响应式唤醒消息，到 reactiveFollowupMs 上限后自动清掉 awaitingFollowup
    await context.runtime.startTurn(turn(threadRef, "bg-subagent-silent"));
    await vi.waitFor(() => expect(context.ofType("background.tasks-updated")).toHaveLength(6));
    expect(context.ofType("background.tasks-updated").slice(3).map((event) => event.payload)).toEqual([
      { tasks: [expect.objectContaining({ taskId: "sub-1", title: "Researcher" })] },
      { tasks: [], awaitingFollowup: true },
      { tasks: [] },
    ]);
    expect(context.runtime.backgroundOnlySessions()).toBe(0);
  });
});
