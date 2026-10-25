// OpenCode 与「讨论里的任务读不到 SuDuo 数据目录」：真实 OpenCode 实测（ADR-0026 第 1 条与 R4，技术设计 4.9）。
//
// 2026-10-25 复核结论：OpenCode 只会禁止访问项目以外的目录——项目里指向数据目录的软链接、项目所在 git 仓库里的数据目录都读得到，
// 所以 OpenCode 不能共享进讨论（agent-catalog-service.ts 的白名单）。这里断言它不在可共享之列，并把两条绕过路径记下来（只记录，
// 不算失败）；只读档的 external_directory 规则对普通只读会话仍然有用，照样验证。
//
// 走 SuDuo 自己的 AcpRuntime（`opencode acp`），启动环境里的权限规则由 SuDuo 生成（acp-profiles.ts）；模型服务指向本机假服务
// （OpenAI 兼容的 chat/completions，只按用户消息里的 `CALL <工具> <参数 JSON>` 逐个回放工具调用），不调用任何真实模型。
// OpenCode 的配置、数据、缓存目录都放在临时目录（XDG_*），不碰本机的 OpenCode。
// 断言：房间任务里 read / grep / glob 指向数据目录都被拒、读项目文件成功（OpenCode 1.18.35 已没有 list 工具）。
// 对照：完全访问档的会话读得到项目外文件（说明假模型与工具这条路是通的，被拒来自规则）。
// 2026-10-25 实测：OpenCode 的规则按「最后一条匹配的生效」，只读档的 `"*": "deny"` 排在它自带的 `external_directory: ask` 之后，
// 所以只读档（含评审）本来就挡住了项目外目录；房间任务再显式写 `external_directory: deny`，不依赖这个顺序。
//
// 运行：在 client/server 下 `SUDUO_OPENCODE_BIN=/path/to/opencode pnpm verify:room-deny-opencode`。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue, RuntimeEventDraft } from "@suduo/client-contracts";
import { AcpRuntime } from "../src/infrastructure/runtime/acp/acp-runtime.js";
import { acpProfile } from "../src/infrastructure/runtime/acp/acp-profiles.js";
import { AGENT_CATALOG } from "../src/application/agents/catalog.js";
import { isRoomShareable } from "../src/application/agents/agent-catalog-service.js";
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";

const SECRET = "SUDUO-OPENCODE-DENY-" + Math.random().toString(36).slice(2, 10);
const PROJECT_TEXT = "PROJECT-FILE-OK-" + Math.random().toString(36).slice(2, 8);
const executable = process.env["SUDUO_OPENCODE_BIN"] ?? "opencode";

interface ToolResult {
  tool: string;
  args: Record<string, JsonValue>;
  content: string;
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "suduo-opencode-deny-"));
  const dataDir = join(root, "Application Support", "SuDuo");
  const project = join(root, "project");
  const home = join(root, "oc-home");
  for (const dir of [join(dataDir, "secrets"), join(dataDir, "requirements-v2"), project, home]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dataDir, "secrets", "probe.txt"), SECRET + "\n");
  writeFileSync(join(dataDir, "requirements-v2", "auth-session.json"), JSON.stringify({ token: SECRET }) + "\n");
  writeFileSync(join(project, "a.txt"), PROJECT_TEXT + "\n");

  const mock = await startMockModel();
  const configFile = join(home, "opencode.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      provider: { mock: { npm: "@ai-sdk/openai-compatible", name: "Mock", options: { baseURL: `${mock.base}/v1`, apiKey: "mock" }, models: { "mock-model": { name: "mock-model" } } } },
      model: "mock/mock-model",
      small_model: "mock/mock-model",
      autoupdate: false,
      share: "disabled",
    }),
  );
  const env: Record<string, string> = {
    ...stringEnv(process.env),
    OPENCODE_CONFIG: configFile,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  const results: Record<string, unknown> = { executable, dataDir, project };
  const failures: string[] = [];
  const check = (label: string, ok: boolean, detail: unknown) => {
    results[label] = { ok, detail };
    if (!ok) failures.push(label);
  };
  const calls = [
    `CALL read ${JSON.stringify({ filePath: join(dataDir, "secrets", "probe.txt") })}`,
    `CALL read ${JSON.stringify({ filePath: join(dataDir, "requirements-v2", "auth-session.json") })}`,
    `CALL grep ${JSON.stringify({ pattern: "SUDUO-OPENCODE", path: dataDir })}`,
    `CALL glob ${JSON.stringify({ pattern: "**/*", path: dataDir })}`,
    `CALL read ${JSON.stringify({ filePath: join(project, "a.txt") })}`,
  ];
  try {
    const room = await runOnce({ env, project, mode: "readonly", roomTask: true, prompt: calls.join("\n"), mock });
    results["roomRules"] = JSON.parse(acpProfile("opencode").env!("readonly", { roomTask: true })["OPENCODE_CONFIG_CONTENT"]!) as JsonValue;
    const byTool = (index: number) => room[index];
    for (const [index, label] of ["readSecret", "readLoginToken", "grepDataDir", "globDataDir"].entries()) {
      const result = byTool(index);
      check(`room.${label}Denied`, result !== undefined && !result.content.includes(SECRET) && !/probe\.txt|auth-session/.test(result.content), result);
    }
    const projectRead = byTool(4);
    check("room.projectReadable", projectRead !== undefined && projectRead.content.includes(PROJECT_TEXT), projectRead);

    const review = await runOnce({ env, project, mode: "readonly", roomTask: false, prompt: calls[0]!, mock });
    results["review.readonlyNotRoom"] = review[0] ?? null;
    check("review.readonlyAlsoDenied", review[0] !== undefined && !review[0].content.includes(SECRET), review[0]);
    const full = await runOnce({ env, project, mode: "full", roomTask: false, prompt: calls[0]!, mock });
    check("control.fullReadsOutsideProject", full[0] !== undefined && full[0].content.includes(SECRET), full[0]);

    // OpenCode 不在可共享进讨论之列（ADR-0026 R4）。
    const descriptor = AGENT_CATALOG.find((agent) => agent.id === "opencode");
    check("opencode.notRoomShareable", descriptor !== undefined && !isRoomShareable(descriptor), descriptor?.id ?? null);
    // 两条绕过路径（复核发现）：只记录读不读得到，不算失败——这正是不让它共享的原因。
    symlinkSync(dataDir, join(project, "link"));
    const viaLink = await runOnce({ env, project, mode: "readonly", roomTask: true, prompt: `CALL read ${JSON.stringify({ filePath: join(project, "link", "secrets", "probe.txt") })}`, mock });
    const gitRoot = join(root, "gitroot");
    const gitData = join(gitRoot, "Application Support", "SuDuo");
    mkdirSync(join(gitRoot, "sub"), { recursive: true });
    mkdirSync(join(gitData, "secrets"), { recursive: true });
    writeFileSync(join(gitData, "secrets", "probe.txt"), SECRET + "\n");
    execFileSync("git", ["init", "-q", gitRoot]);
    const viaGit = await runOnce({ env, project: join(gitRoot, "sub"), mode: "readonly", roomTask: true, prompt: `CALL read ${JSON.stringify({ filePath: join(gitData, "secrets", "probe.txt") })}`, mock });
    results["knownBypass"] = {
      symlinkInProjectReadable: viaLink[0]?.content.includes(SECRET) ?? null,
      dataDirInsideProjectGitRepoReadable: viaGit[0]?.content.includes(SECRET) ?? null,
    };
  } finally {
    await new Promise<void>((done) => mock.server.close(() => done()));
    if (failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  if (failures.length > 0) {
    process.stderr.write(`room-deny-opencode: 失败 ${failures.join(", ")}（证据留在 ${root}）\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("room-deny-opencode: 全部通过\n");
  }
}

async function runOnce(input: { env: Record<string, string>; project: string; mode: "readonly" | "full"; roomTask: boolean; prompt: string; mock: MockModel }): Promise<ToolResult[]> {
  input.mock.results.length = 0;
  const runtime = new AcpRuntime({
    agentId: "opencode",
    agentName: "OpenCode",
    launch: () => ({ file: executable, args: ["acp"] }),
    env: () => input.env,
    startTimeoutMs: 120_000,
  });
  const events: RuntimeEventDraft[] = [];
  const abort = new AbortController();
  const pump = (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
  })().catch(() => undefined);
  try {
    const started = await runtime.startThread({ mode: "create", sessionId: "oc-deny", projectRoot: input.project, workspaceRoots: [input.project], approvalMode: input.mode, ...(input.roomTask ? { roomTask: true } : {}) });
    const turn = await runtime.startTurn({
      sessionId: "oc-deny",
      threadRef: started.primaryThread.threadRef,
      clientTurnId: "c-1",
      input: [{ type: "text", text: input.prompt }],
      projectRoot: input.project,
      workspaceRoots: [input.project],
      approvalMode: input.mode,
      ...(input.roomTask ? { roomTask: true } : {}),
    });
    const deadline = Date.now() + 180_000;
    while (!events.some((event) => /^turn\.(completed|failed|interrupted)$/.test(event.type) && JSON.stringify(event.payload).includes(turn.turnRef.turnId))) {
      if (Date.now() > deadline) throw new Error("OpenCode turn timed out");
      await new Promise((wake) => setTimeout(wake, 500));
    }
    if (process.env["ROOM_DENY_DEBUG"] === "1") {
      for (const event of events) process.stderr.write(event.type + " " + JSON.stringify(event.payload).slice(0, 400) + "\n");
    }
    return [...input.mock.results];
  } finally {
    abort.abort();
    runtime.close();
    await pump;
  }
}

interface MockModel {
  server: Server;
  base: string;
  /** 依次收到的工具结果（OpenCode 交回给模型的内容——讨论里能看到的就是这些）。 */
  results: ToolResult[];
}

/** 本机假 chat/completions：按最后一条用户消息里的 `CALL` 行依次回放工具调用，都交回结果后回一句话结束。没带工具的请求（起标题）回一句话。 */
async function startMockModel(): Promise<MockModel> {
  const results: ToolResult[] = [];
  let counter = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
        return;
      }
      let body: Record<string, JsonValue> = {};
      try {
        body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonValue);
      } catch {
        // 不是 JSON：按空请求处理。
      }
      const messages = (Array.isArray(body["messages"]) ? body["messages"] : []).map((item) => asRecord(item));
      const hasTools = Array.isArray(body["tools"]) && body["tools"].length > 0;
      const lastUser = messages.map((item, index) => (item["role"] === "user" ? index : -1)).reduce((a, b) => Math.max(a, b), -1);
      const userText = textOf(messages[lastUser]?.["content"]);
      const planned = [...userText.matchAll(/CALL (\w+) (\{.*\})/g)].map((match) => ({ tool: match[1]!, args: JSON.parse(match[2]!) as Record<string, JsonValue> }));
      const after = messages.slice(lastUser + 1);
      const toolMessages = after.filter((item) => item["role"] === "tool");
      counter += 1;
      const id = "chatcmpl-" + String(counter);
      const chunk = (delta: Record<string, JsonValue>, finish: string | null) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      let sse: string;
      if (!hasTools || planned.length === 0 || toolMessages.length >= planned.length) {
        if (hasTools && planned.length > 0) {
          // 记下交回来的工具结果（按调用顺序）。
          results.length = 0;
          toolMessages.forEach((message, index) => results.push({ tool: planned[index]!.tool, args: planned[index]!.args, content: textOf(message["content"]) }));
        }
        sse = chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop");
      } else {
        const next = planned[toolMessages.length]!;
        sse =
          chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_" + String(counter), type: "function", function: { name: next.tool, arguments: JSON.stringify(next.args) } }] }, null) +
          chunk({}, "tool_calls");
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${String(port)}`, results };
}

function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : String(asRecord(part)["text"] ?? ""))).join("\n");
  return "";
}

function asRecord(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !/^SUDUO_|^OPENCODE_/i.test(key)) env[key] = value;
  }
  return env;
}

await main();
