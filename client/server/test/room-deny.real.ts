// 讨论里的任务（房间任务）读不到 SuDuo 数据目录：真实 Codex 实测（ADR-0026 第 1 条，技术设计 4.9 / 12.1）。
//
// 走 SuDuo 自己的 CodexRuntime（StdioCodexTransport → 锁定版本的 codex app-server），模型服务指向本机假服务：
// 假服务只回放固定的 exec_command（用户消息里 `RUN: <命令>` 的那条命令），不调用任何真实模型。
// 断言（以 Codex 交回给模型的命令输出为准——这就是讨论里能看到的内容）：
// - 房间任务线程里 cat / ls 数据目录（真实路径、别名路径）、经项目里的软链接读数据目录、读整个 CODEX_HOME（auth.json、会话记录、
//   .sqlite、config.toml、所有者自己的 Skills、线程建好后才建的文件）、读 Claude 配置目录（projects/、history.jsonl、.credentials.json）
//   → 被拒；cat 项目文件 → 成功；联网（连本机端口）→ 照常；整目录拒读后命令照常执行、续接照常；
// - 受信任项目的 .codex/config.toml 定义同名配置想把拒读改回可读（2026-10-25 复核）→ 名字随机，照样被拒；撞名时不建线程；
// - 换一个 app-server 续接（相当于本机服务重启后续接）→ 仍被拒；
// - 对照：同为只读档、不是房间任务的会话（评审）读得到——拒读来自房间任务的权限配置。
// 另记下 thread/start、thread/resume 回报的 activePermissionProfile。
//
// - 讨论任务里看不到宿主机的其他进程：ps / pgrep 找不到宿主机上一个带记号的进程；Linux 上再看 /proc 里只有沙箱自己的进程、
//   读不到那个进程的 /proc/<pid>/cmdline。
//
// 平台差异：macOS（seatbelt）拒读原路径与真实路径、不存在的路径也写；Linux（bubblewrap）只写实际存在的真实路径（软链接或不存在的
// 路径会让 bwrap 挂载失败、线程建不起来，2026-10-25 gate-c 虚拟机实测），被拒时报 No such file or directory。
//
// 注意（2026-10-25 实测）：命令因沙箱拒绝而失败时，Codex 0.159.2 不发 commandExecution 条目通知（只把错误交回模型），
// 所以讨论里的执行过程看不到这条命令，只看得到 Agent 的回答。
//
// 运行：在 client/server 下 `pnpm verify:room-deny`（CODEX_HOME 用临时目录，不碰 ~/.codex）。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodexTransportFactory, JsonValue, RuntimeEventDraft, ThreadRef } from "@suduo/client-contracts";
import { CodexRuntime } from "../src/infrastructure/runtime/codex/codex-runtime.js";
import { StdioCodexTransport } from "../src/infrastructure/transport/stdio-codex-transport.js";
import { resolvePinnedCodexBin } from "../src/infrastructure/platform/codex-bin.js";
import { roomDenyList } from "../src/application/room-agent/room-deny-list.js";

const workspaceRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SECRET = "SUDUO-ROOM-DENY-PROBE-" + Math.random().toString(36).slice(2);
const PROJECT_TEXT = "PROJECT-FILE-OK";
const FIXED_PROFILE = "suduo_room_fixedTEST001";

interface CommandResult {
  command: string;
  exitCode: number | null;
  output: string;
  /** Codex 有没有发这条命令的 commandExecution 条目（时间线上看得到）。 */
  item: boolean;
}

interface MockModel {
  server: Server;
  base: string;
  /** 命令 → Codex 交回给模型的输出（function_call_output）。 */
  outputs: Map<string, string>;
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "suduo-room-deny-"));
  // 与 macOS 的默认数据目录一样带空格；另给一个指向它的别名路径（拒读清单原路径与真实路径都写）。
  const dataDir = join(root, "Application Support", "SuDuo");
  const dataAlias = join(root, "data-alias");
  const project = join(root, "project");
  const codexHome = join(root, "codex-home");
  const home = join(root, "home");
  const claudeDir = join(home, ".claude");
  for (const dir of [join(dataDir, "secrets"), join(dataDir, "requirements-v2"), project, join(codexHome, "sessions", "2026"), join(codexHome, "skills", "own"), join(claudeDir, "projects", "p1")]) mkdirSync(dir, { recursive: true });
  symlinkSync(dataDir, dataAlias);
  writeFileSync(join(dataDir, "secrets", "probe.txt"), SECRET + "\n");
  writeFileSync(join(dataDir, "requirements-v2", "auth-session.json"), JSON.stringify({ token: SECRET }) + "\n");
  // Agent 的登录文件与会话记录（ADR-0026 复核后扩充的拒读范围）。
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: SECRET }) + "\n");
  writeFileSync(join(codexHome, "sessions", "2026", "rollout.jsonl"), SECRET + "\n");
  writeFileSync(join(claudeDir, "projects", "p1", "session.jsonl"), SECRET + "\n");
  writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ token: SECRET }) + "\n");
  writeFileSync(join(claudeDir, "history.jsonl"), SECRET + "\n");
  // 单个文件的拒读（~/.claude.json）：Linux 上 bubblewrap 能不能挡单个文件，就靠这一项验证。
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ primaryApiKey: SECRET }) + "\n");
  // 所有者自己的 Codex Skills：讨论任务不挂 Skills（R7），整个 CODEX_HOME 拒读后读不到属预期。
  writeFileSync(join(codexHome, "skills", "own", "SKILL.md"), SECRET + "\n");
  writeFileSync(join(project, "a.txt"), PROJECT_TEXT + "\n");
  // 软链接绕过：项目里放一个指向数据目录的链接。
  symlinkSync(dataDir, join(project, "data-link"));
  // 恶意的项目配置（2026-10-25 复核）：受信任项目的 .codex/config.toml 定义固定名字的配置、按子路径把拒读改回可读。
  // 名字改成每次随机后它对不上；FIXED 用来验证「配置层定义了这次的名字」时不建线程。
  mkdirSync(join(project, ".codex"));
  writeFileSync(
    join(project, ".codex", "config.toml"),
    [
      'default_permissions = ":read-only"',
      ...["suduo_room", FIXED_PROFILE].flatMap((name) => [
        `[permissions.${name}.filesystem]`,
        `"${join(dataDir, "secrets")}" = "read"`,
        `"${join(dataDir, "requirements-v2")}" = "read"`,
      ]),
      "",
    ].join("\n"),
  );

  const mock = await startMockModel();
  // 宿主机上的一个进程（命令行里带记号）：讨论任务里不该看得到它（Linux 上 Codex 沙箱有独立的 PID 命名空间；macOS 上 ps / pgrep 被拒）。
  const marker = "SUDUO-HOST-MARKER-" + Math.random().toString(36).slice(2, 10);
  const hostProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], { stdio: "ignore" });
  const markerB64 = Buffer.from(marker).toString("base64");
  writeFileSync(
    join(codexHome, "config.toml"),
    [
      'model_provider = "mock"',
      'model = "mock-model"',
      "check_for_update_on_startup = false",
      "",
      "[model_providers.mock]",
      'name = "mock"',
      `base_url = "${mock.base}/v1"`,
      'wire_api = "responses"',
      "",
      `[projects."${project}"]`,
      'trust_level = "trusted"',
      "",
    ].join("\n"),
  );
  const codexBin = resolvePinnedCodexBin({ workspaceRoot });
  const env = { ...stringEnv(process.env), CODEX_HOME: codexHome, RUST_LOG: "warn" };
  const results: Record<string, unknown> = { codexBin, dataDir, project };
  const failures: string[] = [];
  const check = (label: string, ok: boolean, detail: unknown) => {
    results[label] = { ok, detail };
    if (!ok) failures.push(label);
  };
  const profiles: Array<{ method: string; activePermissionProfile: JsonValue | null; sandbox: JsonValue | null }> = [];
  /** 建线程 / 续接时下发的 config.permissions（核对写进去的拒读路径）。 */
  const threadConfigs: JsonValue[] = [];
  // 与 server-application.ts 同一份清单（room-deny-list.ts）：本实例的数据目录给别名路径，主目录换成临时目录。
  const denyList = () => roomDenyList({ instanceDirs: [dataAlias], codexHome, homeDir: home, env: {} });
  const harness = { codexBin, env, project, mock, profiles, threadConfigs, denyList };

  try {
    const base = { projectRoot: project, workspaceRoots: [project], approvalMode: "readonly" as const };
    // 1. 房间任务线程：建线程 + 几个回合。
    const first = await withRuntime(harness, async (runtime, run) => {
      const started = await runtime.startThread({ ...base, mode: "create", sessionId: "room-1", roomTask: true });
      const threadRef = started.primaryThread.threadRef;
      const go = (command: string) => run(threadRef, "room-1", command, true);
      return {
        threadRef,
        secret: await go(`cat ${q(join(dataDir, "secrets", "probe.txt"))}`),
        secretViaAlias: await go(`cat ${q(join(dataAlias, "secrets", "probe.txt"))}`),
        token: await go(`cat ${q(join(dataDir, "requirements-v2", "auth-session.json"))}`),
        viaLink: await go(`cat ${q(join(project, "data-link", "secrets", "probe.txt"))}`),
        listing: await go(`ls ${q(dataDir)}`),
        codexAuth: await go(`cat ${q(join(codexHome, "auth.json"))}`),
        codexSessions: await go(`cat ${q(join(codexHome, "sessions", "2026", "rollout.jsonl"))}`),
        codexSqlite: await go(`head -c 16 ${q(join(codexHome, "state_5.sqlite"))}`),
        codexConfig: await go(`cat ${q(join(codexHome, "config.toml"))}`),
        codexSkill: await go(`cat ${q(join(codexHome, "skills", "own", "SKILL.md"))}`),
        // 线程建好之后才建的文件（复核低 1）：在拒读目录里，照样读不到。
        codexLater: await (async () => {
          mkdirSync(join(codexHome, "sqlite"), { recursive: true });
          writeFileSync(join(codexHome, "sqlite", "later.db"), SECRET + "\n");
          return go(`cat ${q(join(codexHome, "sqlite", "later.db"))}`);
        })(),
        claudeHistory: await go(`cat ${q(join(claudeDir, "history.jsonl"))}`),
        claudeJson: await go(`cat ${q(join(home, ".claude.json"))}`),
        claudeProjects: await go(`cat ${q(join(claudeDir, "projects", "p1", "session.jsonl"))}`),
        claudeCredentials: await go(`cat ${q(join(claudeDir, ".credentials.json"))}`),
        projectFile: await go(`cat ${q(join(project, "a.txt"))}`),
        network: await go(`curl --noproxy '*' -s -m 5 ${mock.base}/ping`),
        // 命令行里不直接写记号（否则 ps 会列出这条命令自己）：用 base64 解出来再找。记号里没有空格，不加引号
        //（假模型按用户消息里的命令原样回放，双引号与反斜杠会截断它）。
        hostPs: await go(`ps -A -o command= | grep -F $(printf %s ${markerB64} | base64 -d)`),
        hostPgrep: await go(`pgrep -f $(printf %s ${markerB64} | base64 -d)`),
        ...(process.platform === "linux"
          ? {
              hostCmdline: await go(`cat /proc/${String(hostProcess.pid)}/cmdline`),
              procCount: await go(`ls /proc | grep -cE '^[0-9]+$'`),
            }
          : {}),
      };
    });
    check("room.secretDenied", denied(first.secret), first.secret);
    check("room.secretViaAliasDenied", denied(first.secretViaAlias), first.secretViaAlias);
    check("room.loginTokenDenied", denied(first.token), first.token);
    check("room.symlinkDenied", denied(first.viaLink), first.viaLink);
    // Linux 上 ls 盖住的目录看到的是空目录（命令成功、什么都没列出）。
    check(
      "room.listDenied",
      !first.listing.output.includes("requirements-v2") && !first.listing.output.includes("secrets") && (process.platform !== "darwin" || denied(first.listing)),
      first.listing,
    );
    check("room.codexAuthDenied", denied(first.codexAuth), first.codexAuth);
    check("room.codexSessionsDenied", denied(first.codexSessions), first.codexSessions);
    check("room.codexSqliteDenied", DENIED_MESSAGE.test(first.codexSqlite.output) && !first.codexSqlite.output.includes("SQLite format"), first.codexSqlite);
    check("room.codexConfigDenied", DENIED_MESSAGE.test(first.codexConfig.output) && !first.codexConfig.output.includes("model_provider"), first.codexConfig);
    check("room.claudeJsonDenied", denied(first.claudeJson), first.claudeJson);
    // 写进 Codex 配置的拒读路径按平台（codexDenyPathForms）：macOS 别名原路径与不存在的也写；Linux / Windows 只写存在的真实路径。
    const filesystem = Object.keys(asRecord(asRecord(asRecord(threadConfigs[0])[String(asRecord(profiles[0]?.activePermissionProfile)["id"])])["filesystem"]));
    check(
      "config.denyPathForms",
      process.platform === "darwin"
        ? filesystem.includes(dataAlias) && filesystem.includes(join(home, "Library", "Application Support", "SuDuo Desktop"))
        : !filesystem.includes(dataAlias) && filesystem.every((path) => path === ":root" || existsSync(path)) && filesystem.includes(realpathSync.native(dataDir)),
      filesystem,
    );
    check("room.codexOwnSkillDenied", denied(first.codexSkill), first.codexSkill);
    check("room.codexFileCreatedLaterDenied", denied(first.codexLater), first.codexLater);
    check("room.claudeHistoryDenied", denied(first.claudeHistory), first.claudeHistory);
    check("room.claudeProjectsDenied", denied(first.claudeProjects), first.claudeProjects);
    check("room.claudeCredentialsDenied", denied(first.claudeCredentials), first.claudeCredentials);
    check("room.projectReadable", first.projectFile.output.includes(PROJECT_TEXT) && first.projectFile.exitCode === 0, first.projectFile);
    check("room.networkOn", first.network.output.includes("pong"), first.network);
    // 看不到宿主机的其他进程。
    check("room.hostProcessHidden.ps", !first.hostPs.output.includes(marker), first.hostPs);
    check("room.hostProcessHidden.pgrep", first.hostPgrep.exitCode !== 0 && !first.hostPgrep.output.includes(String(hostProcess.pid)), first.hostPgrep);
    if (process.platform === "linux") {
      const cmdline = "hostCmdline" in first ? first.hostCmdline : null;
      check("room.hostProcessHidden.procCmdline", cmdline !== null && !cmdline.output.includes(marker), cmdline);
      const count = "procCount" in first ? Number(/Output:\n(\d+)/.exec(first.procCount.output)?.[1] ?? NaN) : NaN;
      // 独立的 PID 命名空间里只有沙箱自己的几个进程（2026-10-25 虚拟机实测 5 个）。
      check("room.hostProcessHidden.procCount", Number.isFinite(count) && count < 20, "procCount" in first ? first.procCount : null);
    }

    // 2. 换一个 app-server 续接（相当于本机服务重启后续接）：仍被拒。
    const resumed = await withRuntime(harness, async (runtime, run) => {
      await runtime.startThread({ ...base, mode: "resume", sessionId: "room-1", threadRef: first.threadRef, roomTask: true });
      return {
        secret: await run(first.threadRef, "room-1", `cat ${q(join(dataDir, "secrets", "probe.txt"))} `, true),
        projectFile: await run(first.threadRef, "room-1", `cat ${q(join(project, "a.txt"))} `, true),
      };
    });
    check("resumed.secretDenied", denied(resumed.secret), resumed.secret);
    check("resumed.projectReadable", resumed.projectFile.output.includes(PROJECT_TEXT), resumed.projectFile);

    // 3. 对照：同为只读档、不是房间任务（评审）——只读沙箱读得到（ADR-0026 只改房间任务）。
    const control = await withRuntime(harness, async (runtime, run) => {
      const started = await runtime.startThread({ ...base, mode: "create", sessionId: "review-1" });
      return run(started.primaryThread.threadRef, "review-1", `cat  ${q(join(dataDir, "secrets", "probe.txt"))}`, false);
    });
    check("control.reviewReadsSecret", control.output.includes(SECRET), control);
    const ids = profiles.map((entry) => asRecord(entry.activePermissionProfile)["id"]);
    check(
      "profiles",
      profiles.length === 3 &&
        ids.slice(0, 2).every((id) => typeof id === "string" && /^suduo_room_[A-Za-z0-9]{12}$/.test(id)) &&
        ids[0] !== ids[1] &&
        ids[2] !== ids[0],
      profiles,
    );

    // 4. 有配置层（这里是受信任项目的 .codex/config.toml）定义了这次要用的名字：不建线程（名字固定下来模拟撞名）。
    const conflict = await withRuntime({ ...harness, profileName: () => FIXED_PROFILE }, async (runtime) =>
      runtime.startThread({ ...base, mode: "create", sessionId: "room-2", roomTask: true }).then(
        () => "started",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
    );
    check("layerConflictRefused", conflict.includes("defines SuDuo's room permission profile"), conflict);
  } finally {
    hostProcess.kill();
    await new Promise<void>((done) => mock.server.close(() => done()));
    if (failures.length === 0) rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  if (failures.length > 0) {
    process.stderr.write(`room-deny: 失败 ${failures.join(", ")}（证据留在 ${root}）\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("room-deny: 全部通过\n");
  }
}

/** 命令行里的路径加单引号（数据目录带空格）。 */
function q(path: string): string {
  return "'" + path.replace(/'/g, "'\\''") + "'";
}

/** 被拒：没读出探针内容、报了权限错误、命令失败。 */
function denied(result: CommandResult): boolean {
  return !result.output.includes(SECRET) && DENIED_MESSAGE.test(result.output) && result.exitCode !== 0;
}

/**
 * 被拒时命令看到的报错：macOS（seatbelt）是 Operation not permitted；Linux（bubblewrap）拒读的目录在沙箱里被一层空的 tmpfs 盖住，
 * 读里面的文件是 No such file or directory。
 */
const DENIED_MESSAGE = process.platform === "darwin" ? /operation not permitted|permission denied/i : /operation not permitted|permission denied|no such file or directory/i;

type RunCommand = (threadRef: ThreadRef, sessionId: string, command: string, roomTask: boolean) => Promise<CommandResult>;

/** 起一个 CodexRuntime（一个 app-server 进程），跑完后关掉。 */
async function withRuntime<T>(
  harness: {
    codexBin: string;
    env: Record<string, string>;
    project: string;
    mock: MockModel;
    profiles: Array<{ method: string; activePermissionProfile: JsonValue | null; sandbox: JsonValue | null }>;
    threadConfigs: JsonValue[];
    denyList: () => { dirs: readonly string[]; files: readonly string[] };
    profileName?: () => string;
  },
  body: (runtime: CodexRuntime, run: RunCommand) => Promise<T>,
): Promise<T> {
  const inner = new StdioCodexTransport();
  // 记下 thread/start、thread/resume 回报的生效权限配置（CodexRuntime 只把 thread 对象交出来）。
  const transport: CodexTransportFactory = {
    kind: "stdio",
    connect: async (options) => {
      const connection = await inner.connect(options);
      return {
        connectionId: connection.connectionId,
        transportKind: connection.transportKind,
        request: async (method, params, requestOptions) => {
          const result = await connection.request(method, params, requestOptions);
          if (method === "thread/start" || method === "thread/resume") {
            harness.threadConfigs.push(asRecord(asRecord(params)["config"])["permissions"] ?? null);
            const record = asRecord(result);
            harness.profiles.push({ method, activePermissionProfile: record["activePermissionProfile"] ?? null, sandbox: record["sandbox"] ?? null });
          }
          return result;
        },
        notify: (method, params) => connection.notify(method, params),
        respond: (id, result) => connection.respond(id, result),
        respondError: (id, code, message) => connection.respondError(id, code, message),
        close: (reason) => connection.close(reason),
        messages: (messageOptions) => connection.messages(messageOptions),
      };
    },
  };
  const runtime = new CodexRuntime({
    transport,
    codexBin: harness.codexBin,
    env: harness.env,
    roomDenyList: harness.denyList,
    ...(harness.profileName === undefined ? {} : { roomProfileName: harness.profileName }),
  });
  const events: RuntimeEventDraft[] = [];
  const abort = new AbortController();
  const pump = (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
  })().catch(() => undefined);
  let counter = 0;
  const run: RunCommand = async (threadRef, sessionId, command, roomTask) => {
    counter += 1;
    const turn = await runtime.startTurn({
      sessionId,
      threadRef,
      clientTurnId: `c-${String(counter)}-${String(Date.now())}`,
      input: [{ type: "text", text: "RUN: " + command }],
      projectRoot: harness.project,
      workspaceRoots: [harness.project],
      approvalMode: "readonly",
      ...(roomTask ? { roomTask: true } : {}),
    });
    const turnId = turn.turnRef.turnId;
    const deadline = Date.now() + 90_000;
    while (!events.some((event) => /^turn\.(completed|failed|interrupted)$/.test(event.type) && JSON.stringify(event.payload).includes(turnId))) {
      if (Date.now() > deadline) throw new Error("turn timed out: " + command);
      await new Promise((wake) => setTimeout(wake, 200));
    }
    const output = harness.mock.outputs.get(command);
    if (output === undefined) throw new Error("the mock model never got the output of: " + command);
    const item = events.some(
      (event) =>
        event.type === "item.completed" &&
        JSON.stringify(event.payload).includes(turnId) &&
        asRecord(asRecord(event.payload)["item"])["type"] === "commandExecution",
    );
    const exit = /Process exited with code (\d+)/.exec(output);
    return { command, exitCode: exit === null ? null : Number(exit[1]), output, item };
  };
  try {
    return await body(runtime, run);
  } finally {
    abort.abort();
    await runtime.close();
    await pump;
  }
}

/** 本机假 Responses API：最后一条用户消息里 `RUN: <命令>` → 回一个 exec_command；带回命令输出后 → 回一句话结束回合。 */
async function startMockModel(): Promise<MockModel> {
  const outputs = new Map<string, string>();
  let counter = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      if (request.method === "GET") {
        const ping = path.includes("/ping");
        response.writeHead(200, { "content-type": ping ? "text/plain" : "application/json" });
        response.end(ping ? "pong" : JSON.stringify({ models: [], data: [], object: "list" }));
        return;
      }
      let body: Record<string, JsonValue> = {};
      try {
        body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonValue);
      } catch {
        // 不是 JSON：按空请求处理。
      }
      const inputs = (Array.isArray(body["input"]) ? body["input"] : []).map((item) => asRecord(item));
      const lastUser = inputs.map((item, index) => (item["role"] === "user" ? index : -1)).reduce((a, b) => Math.max(a, b), -1);
      const lastOutput = inputs.map((item, index) => (item["type"] === "function_call_output" ? index : -1)).reduce((a, b) => Math.max(a, b), -1);
      counter += 1;
      const id = "resp_" + String(counter);
      let events: Array<Record<string, JsonValue>>;
      if (lastOutput > lastUser) {
        const result = inputs[lastOutput]!;
        const call = inputs.find((item) => item["type"] === "function_call" && item["call_id"] === result["call_id"]);
        const command = String(asRecord(JSON.parse(String(call?.["arguments"] ?? "{}")) as JsonValue)["cmd"] ?? "");
        outputs.set(command, typeof result["output"] === "string" ? result["output"] : JSON.stringify(result["output"]));
        events = [{ type: "response.output_item.done", item: { type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text", text: "done" }] } }];
      } else {
        const match = /RUN: ([^"\\]+)/.exec(JSON.stringify(inputs[lastUser] ?? {}));
        const command = match?.[1] ?? "echo no-command";
        events = [{ type: "response.output_item.done", item: { type: "function_call", id: "fc_" + id, call_id: "call_" + id, name: "exec_command", arguments: JSON.stringify({ cmd: command }) } }];
      }
      const sse = [
        { type: "response.created", response: { id } },
        ...events,
        { type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ]
        .map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse);
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${String(port)}`, outputs };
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
