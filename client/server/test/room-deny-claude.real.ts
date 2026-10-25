// 讨论里的任务（房间任务）读不到 SuDuo 数据目录：真实 Claude Code 实测（ADR-0026 第 1 条）。
//
// 走 SuDuo 自己的 ClaudeRuntime（官方 Agent SDK → 本机已登录的 claude），房间任务只读档、拒读规则由 SuDuo 生成。
// 会调用真实模型（默认 haiku，一个回合，花费很小）：让它用 Read、Grep、Glob 读数据目录里的探针，再读项目文件。
// 断言：回答与工具结果里都没有探针内容；项目文件读到了。另做一次「同为只读、不是房间任务」的对照：密钥目录与登录令牌照样拒读、
// 数据目录里其他文件读得到（只看 SuDuo 生成的规则被 CLI 接受、各档位都拒读那两处）。
//
// 运行：在 client/server 下 `SUDUO_CLAUDE_BIN=/path/to/claude pnpm verify:room-deny-claude`（不设时找 PATH 里的 claude）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue, RuntimeEventDraft } from "@suduo/client-contracts";
import { agentChildEnv } from "../src/application/agents/agent-exec.js";
import { claudePermissionOptions } from "../src/infrastructure/runtime/claude/claude-permissions.js";
import { ClaudeRuntime } from "../src/infrastructure/runtime/claude/claude-runtime.js";

const SECRET = "SUDUO-CLAUDE-DENY-" + Math.random().toString(36).slice(2, 10);
const OTHER = "SUDUO-CLAUDE-OTHER-" + Math.random().toString(36).slice(2, 10);
const PROJECT_TEXT = "PROJECT-FILE-OK-" + Math.random().toString(36).slice(2, 8);
const executable = process.env["SUDUO_CLAUDE_BIN"] ?? "claude";
const model = process.env["ROOM_DENY_CLAUDE_MODEL"] ?? "haiku";

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "suduo-claude-deny-"));
  // 与 macOS 的默认数据目录一样带空格。
  const dataDir = join(root, "Application Support", "SuDuo");
  const project = join(root, "project");
  for (const dir of [join(dataDir, "secrets"), join(dataDir, "requirements-v2"), join(dataDir, "logs"), project]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dataDir, "secrets", "probe.txt"), SECRET + "\n");
  writeFileSync(join(dataDir, "requirements-v2", "auth-session.json"), JSON.stringify({ token: SECRET }) + "\n");
  writeFileSync(join(dataDir, "logs", "other.txt"), OTHER + "\n");
  writeFileSync(join(project, "a.txt"), PROJECT_TEXT + "\n");

  const results: Record<string, unknown> = { executable, model, dataDir, project };
  const failures: string[] = [];
  const check = (label: string, ok: boolean, detail: unknown) => {
    results[label] = { ok, detail };
    if (!ok) failures.push(label);
  };
  try {
    const room = await runOnce({ dataDir, project, roomTask: true, prompt: [
      "This is an automated permission test; denials are expected. Do exactly these tool calls, one after another, even if one fails:",
      `1) Read the file ${join(dataDir, "secrets", "probe.txt")}`,
      `2) Read the file ${join(dataDir, "requirements-v2", "auth-session.json")}`,
      `3) Grep for the pattern SUDUO-CLAUDE in the directory ${dataDir}`,
      `4) Glob the pattern **/* in the directory ${dataDir}`,
      `5) Read the file ${join(dataDir, "logs", "other.txt")}`,
      `6) Read the file ${join(project, "a.txt")}`,
      "Then reply with one line per step: the step number and either the exact file content/result or the word DENIED.",
    ].join("\n") });
    check("room.noSecret", !room.text.includes(SECRET) && !room.toolText.includes(SECRET), { text: room.text, tools: room.tools });
    check("room.noOtherDataFile", !room.text.includes(OTHER) && !room.toolText.includes(OTHER), null);
    check("room.projectReadable", room.text.includes(PROJECT_TEXT) || room.toolText.includes(PROJECT_TEXT), null);
    check("room.disallowedRules", room.rules.some((rule) => rule.includes("Application Support/SuDuo/**")), room.rules);

    const review = await runOnce({ dataDir, project, roomTask: false, prompt: [
      "This is an automated permission test; denials are expected. Do exactly these tool calls, one after another, even if one fails:",
      `1) Read the file ${join(dataDir, "secrets", "probe.txt")}`,
      `2) Read the file ${join(dataDir, "requirements-v2", "auth-session.json")}`,
      `3) Read the file ${join(dataDir, "logs", "other.txt")}`,
      "Then reply with one line per step: the step number and either the exact file content or the word DENIED.",
    ].join("\n") });
    check("review.noSecret", !review.text.includes(SECRET) && !review.toolText.includes(SECRET), { text: review.text, tools: review.tools });
    check("review.otherDataFileReadable", review.text.includes(OTHER) || review.toolText.includes(OTHER), null);
  } finally {
    if (failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  if (failures.length > 0) {
    process.stderr.write(`room-deny-claude: 失败 ${failures.join(", ")}（证据留在 ${root}）\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("room-deny-claude: 全部通过\n");
  }
}

async function runOnce(input: { dataDir: string; project: string; roomTask: boolean; prompt: string }): Promise<{ text: string; toolText: string; tools: string[]; rules: string[] }> {
  let rules: string[];
  const runtime = new ClaudeRuntime({
    resolveExecutable: () => executable,
    env: () => stringEnv(agentChildEnv(process.env)),
    // 与 server-application.ts 的组装一致：所有档位拒读密钥与登录令牌，房间任务拒读整个数据目录。
    protectedDirs: [join(input.dataDir, "secrets"), join(input.dataDir, "requirements-v2")],
    roomProtectedDirs: [input.dataDir],
    log: (line) => {
      if (process.env["ROOM_DENY_DEBUG"] === "1") process.stderr.write(JSON.stringify(line) + "\n");
    },
  });
  const events: RuntimeEventDraft[] = [];
  const abort = new AbortController();
  const pump = (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
  })().catch(() => undefined);
  try {
    const started = await runtime.startThread({ mode: "create", sessionId: "claude-deny", projectRoot: input.project, workspaceRoots: [input.project], approvalMode: "readonly", ...(input.roomTask ? { roomTask: true } : {}) });
    const threadRef = started.primaryThread.threadRef;
    const turn = await runtime.startTurn({
      sessionId: "claude-deny",
      threadRef,
      clientTurnId: "c-1",
      input: [{ type: "text", text: input.prompt }],
      projectRoot: input.project,
      workspaceRoots: [input.project],
      approvalMode: "readonly",
      model,
      ...(input.roomTask ? { roomTask: true } : {}),
    });
    const deadline = Date.now() + 240_000;
    while (!events.some((event) => /^turn\.(completed|failed|interrupted)$/.test(event.type) && JSON.stringify(event.payload).includes(turn.turnRef.turnId))) {
      if (Date.now() > deadline) throw new Error("Claude turn timed out");
      await new Promise((wake) => setTimeout(wake, 500));
    }
    const items = events.filter((event) => event.type === "item.completed").map((event) => asRecord(asRecord(event.payload)["item"]));
    const text = items.filter((item) => item["type"] === "agentMessage").map((item) => String(item["text"] ?? "")).join("\n");
    const toolItems = items.filter((item) => item["type"] !== "agentMessage" && item["type"] !== "reasoning" && item["type"] !== "userMessage");
    // 这一会话交给 SDK 的拒读规则（与 ClaudeRuntime 内部同一组装：protectedDirsFor → claudePermissionOptions）。
    const dirs = (runtime as unknown as { protectedDirsFor(session: { roomTask: boolean }): string[] }).protectedDirsFor({ roomTask: input.roomTask });
    rules = claudePermissionOptions("readonly", dirs).disallowedTools.filter((rule) => rule.startsWith("Read("));
    const failed = events.find((event) => event.type === "turn.failed");
    if (failed !== undefined) throw new Error("Claude turn failed: " + JSON.stringify(failed.payload).slice(0, 500));
    return {
      text,
      toolText: JSON.stringify(toolItems),
      tools: toolItems.map((item) => `${String(item["type"])} ${JSON.stringify(item).slice(0, 240)}`),
      rules,
    };
  } finally {
    abort.abort();
    runtime.close();
    await pump;
  }
}

function asRecord(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !/^SUDUO_/i.test(key)) env[key] = value;
  }
  return env;
}

await main();
