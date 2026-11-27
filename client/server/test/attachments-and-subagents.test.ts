import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CodexTransportFactory,
  JsonRpcId,
  JsonValue,
  RpcConnection,
  RpcInbound,
  RpcRequestOptions,
  StartThreadResult,
} from "@suduo/client-contracts";
import { ReadableStream as WebReadableStream } from "node:stream/web";
import { saveAttachment } from "../src/infrastructure/workspace/attachment-store.js";
import { verifyPdfStream } from "../src/infrastructure/http/attachment-inline-preview.js";
import { mapRuntimeInputs } from "../src/infrastructure/runtime/codex/codex-input-mapper.js";
import { ClaudeTurnTranslator } from "../src/infrastructure/runtime/claude/claude-translator.js";
import { ClaudeRuntime, type ClaudeSdk } from "../src/infrastructure/runtime/claude/claude-runtime.js";
import { CodexRuntime } from "../src/infrastructure/runtime/codex/codex-runtime.js";
import { AcpTurnTranslator } from "../src/infrastructure/runtime/acp/acp-translator.js";
import { reduceSessionRunStatuses } from "../src/application/session-run-status-reducer.js";
import { closeRunningTurnsAfterRestart, MessageService } from "../src/application/message-service.js";
import { InterruptService } from "../src/application/interrupt-service.js";
import { RuntimeEventIngestor } from "../src/application/runtime-event-ingestor.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import type { DatabasePort } from "../src/infrastructure/db/database-port.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";

const dirs: string[] = [];
const dbs: DatabasePort[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "suduo-slice-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function setupDb() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  dbs.push(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const ledger = new EventLedger(database, events, approvals, { publish: () => undefined }, sessions);
  return {
    database,
    projects,
    sessions,
    threads,
    events,
    approvals,
    ledger,
  };
}

describe("Slice 3: 个人会话多文件存储与三通道原生投递", () => {
  it("saveAttachment 保留原始文件名（含中文）、支持常见文件与无扩展名 UTF-8 文本，拒绝可执行程序", async () => {
    const root = tempDir("suduo-att-");
    const pdfBytes = Buffer.from("%PDF-1.7\nhello pdf\n", "utf8");
    const pdf = await saveAttachment({
      projectId: "p1",
      projectRoot: root,
      mediaType: "application/pdf",
      bytes: pdfBytes,
      fileName: "需求规格说明书 v2.pdf",
    });
    expect(pdf.id).toMatch(/^[0-9a-f-]+\/需求规格说明书 v2\.pdf$/u);
    expect(pdf.fileName).toBe("需求规格说明书 v2.pdf");
    expect(pdf.kind).toBe("file");
    expect(pdf.mediaType).toBe("application/pdf");
    expect(readFileSync(join(root, pdf.relativePath)).equals(pdfBytes)).toBe(true);

    const dockerfile = await saveAttachment({
      projectId: "p1",
      projectRoot: root,
      mediaType: "application/octet-stream",
      bytes: Buffer.from("FROM node:22-alpine\n", "utf8"),
      fileName: "Dockerfile",
    });
    expect(dockerfile.mediaType).toBe("text/plain");
    expect(dockerfile.kind).toBe("file");

    await expect(
      saveAttachment({
        projectId: "p1",
        projectRoot: root,
        mediaType: "application/octet-stream",
        bytes: Buffer.from([0x4d, 0x5a, 0x00, 0x01]),
        fileName: "setup.exe",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("Codex 输入映射：local-file 生成原生 mention + 内联文本或路径提示", () => {
    const root = tempDir("suduo-codex-map-");
    const smallPath = join(root, "note.md");
    writeFileSync(smallPath, "# 标题\n正文", "utf8");
    const pdfPath = join(root, "doc.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.7\n\0binary", "latin1"));

    const mapped = mapRuntimeInputs([
      {
        type: "local-file",
        path: smallPath,
        relativePath: ".suduo/attachments/u1/note.md",
        fileName: "note.md",
        mediaType: "text/markdown",
        size: Buffer.byteLength("# 标题\n正文"),
      },
      {
        type: "local-file",
        path: pdfPath,
        relativePath: ".suduo/attachments/u2/doc.pdf",
        fileName: "doc.pdf",
        mediaType: "application/pdf",
        size: 16,
      },
    ]);

    expect(mapped[0]).toEqual({ type: "mention", name: "note.md", path: smallPath });
    expect((mapped[1] as { text: string }).text).toContain("<attached_file");
    expect((mapped[1] as { text: string }).text).toContain("# 标题");
    expect(mapped[2]).toEqual({ type: "mention", name: "doc.pdf", path: pdfPath });
    expect((mapped[3] as { text: string }).text).toContain("saved at " + pdfPath);
  });

  it("Claude 输入映射：PDF 走原生 document 块，小文本内联，二进制走路径提示", async () => {
    const root = tempDir("suduo-claude-file-");
    const pdfPath = join(root, "spec.pdf");
    writeFileSync(pdfPath, Buffer.from("%PDF-1.4 test"));
    const tsPath = join(root, "index.ts");
    writeFileSync(tsPath, "export const x = 42;\n", "utf8");

    const receivedMessages: SDKUserMessage[] = [];
    const sdk: ClaudeSdk = {
      query: ({ prompt }): Query => {
        const run = (async function* () {
          for await (const msg of prompt) {
            receivedMessages.push(msg);
            break;
          }
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "done",
            usage: { input_tokens: 1, output_tokens: 1 },
          } as never;
        })();
        return Object.assign(run, {
          interrupt: async () => undefined,
          close: () => undefined,
          setPermissionMode: async () => undefined,
          setModel: async () => undefined,
          setMaxThinkingTokens: async () => undefined,
          supportedCommands: async () => [],
          supportedModels: async (): Promise<never[]> => [],
          mcpServerStatus: async () => [],
          accountInfo: async () => ({} as never),
          rewindFiles: async () => ({ canRewind: false }),
          setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
          streamInput: async () => undefined,
          stopTask: async () => undefined,
          initializationResult: async () => ({} as never),
        }) as unknown as Query;
      },
      sessionExists: async () => false,
    };

    const runtime = new ClaudeRuntime({
      sdk,
      resolveExecutable: () => "/usr/bin/claude",
      env: () => ({}),
    });
    const started = await runtime.startThread({
      mode: "create",
      sessionId: "s-claude",
      projectRoot: root,
      workspaceRoots: [root],
      approvalMode: "auto",
    });
    await runtime.startTurn({
      sessionId: "s-claude",
      threadRef: started.primaryThread.threadRef,
      clientTurnId: "ct-1",
      input: [
        {
          type: "local-file",
          path: pdfPath,
          relativePath: ".suduo/attachments/u1/spec.pdf",
          fileName: "spec.pdf",
          mediaType: "application/pdf",
          size: 13,
        },
        {
          type: "local-file",
          path: tsPath,
          relativePath: ".suduo/attachments/u2/index.ts",
          fileName: "index.ts",
          mediaType: "text/typescript",
          size: 21,
        },
      ],
      projectRoot: root,
      workspaceRoots: [root],
      approvalMode: "auto",
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(receivedMessages).toHaveLength(1);
    const content = receivedMessages[0]!.message.content as unknown as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({
      type: "document",
      title: "spec.pdf",
      source: { type: "base64", media_type: "application/pdf" },
    });
    expect(String(content[2]?.["text"])).toContain("export const x = 42;");
  });

  it("MessageService 校验两段式 attachmentId（防路径穿越）并透传 local-file 给运行时", async () => {
    const ctx = setupDb();
    const root = tempDir("suduo-msg-proj-");
    const project = ctx.projects.create({ name: "P", rootPath: root, rootPathKey: root });
    const session = ctx.sessions.create({
      projectId: project.id,
      title: "S",
      state: "active",
      approvalMode: "auto",
      agentId: "codex",
    });
    const threadRef = { runtimeId: "codex-local", runtimeKind: "codex", threadId: "th-1" };
    ctx.threads.attach({ sessionId: session.id, threadRef, role: "primary", ordinal: 0, primary: true, metadata: null });

    const saved = await saveAttachment({
      projectId: project.id,
      projectRoot: root,
      mediaType: "text/plain",
      bytes: Buffer.from("hello world", "utf8"),
      fileName: "notes.txt",
    });

    let capturedInput: unknown = null;
    const registry = new RuntimeRegistry();
    registry.register({
      runtimeId: "codex-local",
      runtimeKind: "codex",
      startThread: async (): Promise<StartThreadResult> => ({
        primaryThread: { threadRef, role: "primary", metadata: null },
        threads: [{ threadRef, role: "primary", metadata: null }],
      }),
      startTurn: async (input) => {
        capturedInput = input.input;
        return { turnRef: { threadId: "th-1", turnId: "t-1" }, acceptedAt: Date.now() };
      },
      approve: async () => ({ acknowledged: true }),
      interrupt: async () => undefined,
      async *subscribe() {},
    });
    const supervisor = {
      ensureReadyOrRebuild: async () => null,
    } as never;
    const service = new MessageService(ctx.projects, ctx.sessions, ctx.threads, registry, supervisor, ctx.ledger, null);

    await expect(
      service.send(session.id, { content: [{ type: "local-file", attachmentId: "../outside.txt" }] }, "idem-bad"),
    ).rejects.toMatchObject({ statusCode: 400 });

    await service.send(
      session.id,
      { content: [{ type: "local-file", attachmentId: saved.id, fileName: "notes.txt", mediaType: "text/plain" }] },
      "idem-ok",
    );
    expect(capturedInput).toMatchObject([
      {
        type: "local-file",
        relativePath: `.suduo/attachments/${saved.id}`,
        fileName: "notes.txt",
        mediaType: "text/plain",
        size: 11,
      },
    ]);
    expect(pathToFileURL((capturedInput as Array<{ path: string }>)[0]!.path).href).toContain("notes.txt");
  });
});

describe("Slice 2: Claude / Codex / ACP 后台子 Agent 与会话运行态治理", () => {
  it("ClaudeTurnTranslator: run_in_background 工具不在启动回包时提前完成，等 task_notification 才收口", () => {
    const t = new ClaudeTurnTranslator({ threadId: "th-1", cwd: "/repo" });
    t.beginTurn("turn-1");

    const started = t.translate({
      type: "assistant",
      message: {
        id: "m1",
        content: [
          {
            type: "tool_use",
            id: "tu-bg-agent",
            name: "Agent",
            input: { description: "审计鉴权模块", prompt: "check auth", run_in_background: true },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    expect(started).toHaveLength(1);
    expect((started[0]!.payload as Record<string, JsonValue>)["item"]).toMatchObject({
      type: "collabAgentToolCall",
      id: "tu-bg-agent",
      status: "inProgress",
      background: true,
    });

    const launchAck = t.translate({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-bg-agent", content: "Async agent launched successfully.", is_error: false }],
      },
      parent_tool_use_id: null,
    });
    expect(launchAck.filter((e) => e.type === "item.completed")).toHaveLength(0);

    const turnDone = t.translate({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "已在后台启动审计子 Agent",
      usage: { input_tokens: 5, output_tokens: 5 },
    });
    expect(turnDone.filter((e) => e.type === "item.completed")).toHaveLength(0);
    expect(turnDone.at(-1)?.type).toBe("turn.completed");

    const notified = t.translate({
      type: "system",
      subtype: "task_notification",
      task_id: "task-1",
      tool_use_id: "tu-bg-agent",
      status: "completed",
      summary: "鉴权模块无越权风险",
    });
    expect(notified).toHaveLength(1);
    expect(notified[0]!.type).toBe("item.completed");
    expect((notified[0]!.payload as Record<string, JsonValue>)["item"]).toMatchObject({
      id: "tu-bg-agent",
      status: "completed",
      background: true,
    });
  });

  it("AcpTurnTranslator: invoke_subagent 映射为 collabAgentToolCall", () => {
    const t = new AcpTurnTranslator({ threadId: "s-1", cwd: "/repo", agentName: "Antigravity" });
    t.beginTurn("turn-1");
    const evs = t.translate({
      sessionUpdate: "tool_call",
      toolCallId: "sub-1",
      title: "invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { Role: "Security Reviewer", Prompt: "Check SQL injection" },
    });
    expect((evs[0]!.payload as Record<string, JsonValue>)["item"]).toMatchObject({
      type: "collabAgentToolCall",
      id: "sub-1",
      tool: "spawnAgent",
      prompt: "Security Reviewer",
      status: "inProgress",
    });
  });

  it("CodexRuntime + RuntimeEventIngestor: 子线程绑定不抢主线程、审批不死锁，未知 threadId 不串会话", async () => {
    const ctx = setupDb();
    const root = tempDir("suduo-codex-sub-");
    const project = ctx.projects.create({ name: "P", rootPath: root, rootPathKey: root });
    const sessionA = ctx.sessions.create({
      projectId: project.id,
      title: "A",
      state: "active",
      approvalMode: "ask",
      agentId: "codex",
    });
    const sessionB = ctx.sessions.create({
      projectId: project.id,
      title: "B",
      state: "active",
      approvalMode: "ask",
      agentId: "codex",
    });

    class StreamingRpcConnection implements RpcConnection {
      readonly connectionId = "conn-1";
      readonly transportKind = "stdio" as const;
      readonly responses: Array<{ id: JsonRpcId; result: JsonValue }> = [];
      private readonly queue: RpcInbound[] = [];
      private wake: (() => void) | null = null;
      private threadCounter = 0;

      push(item: RpcInbound): void {
        this.queue.push(item);
        const w = this.wake;
        this.wake = null;
        w?.();
      }

      async request(method: string, params: JsonValue | undefined, options: RpcRequestOptions): Promise<JsonValue> {
        void params;
        void options;
        if (method === "initialize") return { userAgent: "fake" };
        if (method === "config/read") {
          return {
            config: { model_provider: "fixture" },
            origins: { model_provider: { name: { type: "user" }, version: "v1" } },
            layers: [{ name: { type: "user" }, version: "v1", config: {} }],
          };
        }
        if (method === "thread/start") {
          this.threadCounter += 1;
          return { thread: { id: `primary-${String(this.threadCounter)}` } };
        }
        if (method === "turn/start") return { turn: { id: "turn-main" } };
        return {};
      }

      async notify(method: string, params: JsonValue | undefined): Promise<void> {
        void method;
        void params;
      }
      async respond(id: JsonRpcId, result: JsonValue): Promise<void> {
        this.responses.push({ id, result });
      }
      async respondError(id: JsonRpcId, code: number, message: string): Promise<void> {
        void id;
        void code;
        void message;
      }

      async *messages(options: { signal: AbortSignal }): AsyncIterable<RpcInbound> {
        while (!options.signal.aborted) {
          while (this.queue.length > 0) {
            yield this.queue.shift()!;
          }
          await new Promise<void>((resolve) => {
            this.wake = resolve;
            options.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      }

      async close(): Promise<void> {}
    }

    const conn = new StreamingRpcConnection();
    const transport: CodexTransportFactory = { kind: "stdio", connect: async () => conn };
    const runtime = new CodexRuntime({ transport, codexBin: "fake-codex" });

    const ingestor = new RuntimeEventIngestor(ctx.threads, ctx.ledger);
    const unassociatedErrors: Error[] = [];

    const abort = new AbortController();
    const pump = (async () => {
      for await (const draft of runtime.subscribe({ signal: abort.signal })) {
        try {
          ingestor.ingest(draft);
        } catch (err) {
          if (err instanceof Error) unassociatedErrors.push(err);
        }
      }
    })();

    const startedA = await runtime.startThread({
      mode: "create",
      sessionId: sessionA.id,
      projectRoot: root,
      workspaceRoots: [root],
      approvalMode: "ask",
    });
    const startedB = await runtime.startThread({
      mode: "create",
      sessionId: sessionB.id,
      projectRoot: root,
      workspaceRoots: [root],
      approvalMode: "ask",
    });
    ctx.threads.attach({
      sessionId: sessionA.id,
      threadRef: startedA.primaryThread.threadRef,
      role: "primary",
      ordinal: 0,
      primary: true,
      metadata: null,
    });
    ctx.threads.attach({
      sessionId: sessionB.id,
      threadRef: startedB.primaryThread.threadRef,
      role: "primary",
      ordinal: 0,
      primary: true,
      metadata: null,
    });

    conn.push({
      kind: "notification",
      method: "thread/started",
      params: {
        thread: {
          id: "child-sub-1",
          source: { subAgent: { threadSpawn: { parent_thread_id: "primary-1", depth: 1, agent_role: "explorer" } } },
        },
      },
    });
    conn.push({
      kind: "notification",
      method: "turn/started",
      params: { threadId: "child-sub-1", turn: { id: "child-turn-1" } },
    });
    conn.push({
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { threadId: "child-sub-1", turnId: "child-turn-1", itemId: "m-sub", delta: "internal subagent chatter" },
    });
    conn.push({
      kind: "server-request",
      id: "req-sub-approval",
      method: "item/commandExecution/requestApproval",
      params: { threadId: "child-sub-1", turnId: "child-turn-1", itemId: "cmd-1", command: "ls -la" },
    });
    conn.push({
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { threadId: "stranger-thread-999", turnId: "t-x", itemId: "m-x", delta: "leaked!" },
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    const bindingsA = ctx.threads.listBySession(sessionA.id);
    expect(bindingsA.filter((b) => b.primary)).toHaveLength(1);
    expect(bindingsA.find((b) => b.threadRef.threadId === "child-sub-1")).toMatchObject({
      role: "subagent",
      primary: false,
    });

    const eventsA = ctx.events.listAfter(sessionA.id, 0, 100);
    const eventsB = ctx.events.listAfter(sessionB.id, 0, 100);
    expect(eventsA.some((e) => e.type === "message.delta")).toBe(false);
    expect(eventsB).toHaveLength(0);
    expect(unassociatedErrors.some((e) => e.message.includes("cannot be associated"))).toBe(true);
    expect(eventsA.some((e) => e.type === "background.tasks-updated")).toBe(true);

    const pendingApprovals = ctx.approvals.listBySession(sessionA.id);
    expect(pendingApprovals).toHaveLength(1);
    const approvalThread = ctx.threads.getById(pendingApprovals[0]!.sessionThreadId)!;
    expect(approvalThread.threadRef.threadId).toBe("child-sub-1");

    const ack = await runtime.approve({
      sessionId: sessionA.id,
      threadRef: approvalThread.threadRef,
      approvalRef: pendingApprovals[0]!.runtimeApprovalRef,
      decision: "accept",
    });
    expect(ack.acknowledged).toBe(true);
    expect(conn.responses).toEqual([{ id: "req-sub-approval", result: { decision: "accept" } }]);

    abort.abort();
    await pump.catch(() => undefined);
  });

  it("reduceSessionRunStatuses + InterruptService + 重启收尾：仅后台任务在跑时保持 running 且支持无 409 一键停止", async () => {
    const ctx = setupDb();
    const root = tempDir("suduo-bg-stop-");
    const project = ctx.projects.create({ name: "P", rootPath: root, rootPathKey: root });
    const session = ctx.sessions.create({
      projectId: project.id,
      title: "BG Session",
      state: "active",
      approvalMode: "auto",
      agentId: "claude-code",
    });
    const threadRef = { runtimeId: "claude-code", runtimeKind: "claude", threadId: "th-bg" };
    const binding = ctx.threads.attach({
      sessionId: session.id,
      threadRef,
      role: "primary",
      ordinal: 0,
      primary: true,
      metadata: null,
    });

    ctx.ledger.append({
      sessionId: session.id,
      sessionThreadId: binding.id,
      event: { source: "runtime", type: "turn.started", payload: { turn: { id: "t1" } }, threadRef, turnRef: { threadId: "th-bg", turnId: "t1" }, ts: 1000 },
    });
    ctx.ledger.append({
      sessionId: session.id,
      sessionThreadId: binding.id,
      event: {
        source: "runtime",
        type: "background.tasks-updated",
        payload: {
          tasks: [
            { taskId: "sub-1", kind: "agent", title: "Sub 1", startedAt: 1100 },
            { taskId: "sub-2", kind: "agent", title: "Sub 2", startedAt: 1200 },
          ],
        },
        threadRef,
        turnRef: null,
        ts: 1200,
      },
    });
    ctx.ledger.append({
      sessionId: session.id,
      sessionThreadId: binding.id,
      event: { source: "runtime", type: "turn.completed", payload: { turn: { id: "t1", status: "completed" } }, threadRef, turnRef: { threadId: "th-bg", turnId: "t1" }, ts: 1500 },
    });

    const reduced = reduceSessionRunStatuses(
      [session.id],
      ctx.events.listRunStatusEventsForSessions([session.id]),
    ).get(session.id);
    expect(reduced).toMatchObject({
      running: true,
      backgroundTaskCount: 2,
      lastTurnOutcome: "completed",
    });
    expect(ctx.events.activeBackgroundTaskCount(session.id)).toBe(2);

    let stoppedCount = 0;
    const registry = new RuntimeRegistry();
    registry.register({
      runtimeId: "claude-code",
      runtimeKind: "claude",
      startThread: async () => ({ primaryThread: { threadRef, role: "primary", metadata: null }, threads: [] }),
      startTurn: async () => ({ turnRef: { threadId: "th-bg", turnId: "t2" }, acceptedAt: 2000 }),
      approve: async () => ({ acknowledged: true }),
      interrupt: async () => undefined,
      stopBackgroundTasks: async () => {
        stoppedCount += 1;
      },
      async *subscribe() {},
    });

    const supervisor = { ensureReadyOrRebuild: async () => null } as never;
    const interruptService = new InterruptService(
      ctx.projects,
      ctx.sessions,
      ctx.threads,
      ctx.events,
      registry,
      supervisor,
      ctx.ledger,
    );
    const res = await interruptService.interrupt(session.id, { turnId: "" });
    expect(stoppedCount).toBe(1);
    expect(res.turnId).toBe("");

    const afterStop = reduceSessionRunStatuses(
      [session.id],
      ctx.events.listRunStatusEventsForSessions([session.id]),
    ).get(session.id);
    expect(afterStop).toMatchObject({
      running: false,
      backgroundTaskCount: 0,
    });

    const last = ctx.ledger.append({
      sessionId: session.id,
      sessionThreadId: binding.id,
      event: {
        source: "runtime",
        type: "background.tasks-updated",
        payload: { tasks: [{ taskId: "sub-orphan", kind: "command", title: "npm run watch", startedAt: 3000 }] },
        threadRef,
        turnRef: null,
        ts: 3000,
      },
    });
    const closedCount = closeRunningTurnsAfterRestart(ctx.events, ctx.ledger, last.seq);
    expect(closedCount).toBe(1);
    const afterRestart = reduceSessionRunStatuses(
      [session.id],
      ctx.events.listRunStatusEventsForSessions([session.id]),
    ).get(session.id);
    expect(afterRestart?.running).toBe(false);
  });

  it("独立复核回归：子线程挂载后重建主线程不触发 ordinal 唯一索引冲突；房间 PDF 流嗅探防脚本伪造", async () => {
    const ctx = setupDb();
    const root = tempDir("suduo-rebind-");
    const project = ctx.projects.create({ name: "P", rootPath: root, rootPathKey: root });
    const session = ctx.sessions.create({
      projectId: project.id,
      title: "Rebind Session",
      state: "active",
      approvalMode: "auto",
      agentId: "codex",
    });
    const oldPrimary = { runtimeId: "codex-local", runtimeKind: "codex", threadId: "primary-old" };
    const childSub = { runtimeId: "codex-local", runtimeKind: "codex", threadId: "sub-1" };
    const newPrimary = { runtimeId: "codex-local", runtimeKind: "codex", threadId: "primary-new" };

    ctx.threads.attach({ sessionId: session.id, threadRef: oldPrimary, role: "primary", ordinal: 0, primary: true, metadata: null });
    ctx.threads.attachSubagent({ sessionId: session.id, threadRef: childSub });

    const registry = new RuntimeRegistry();
    registry.register({
      runtimeId: "codex-local",
      runtimeKind: "codex",
      startThread: async (): Promise<StartThreadResult> => ({
        primaryThread: { threadRef: newPrimary, role: "primary", metadata: null },
        threads: [{ threadRef: newPrimary, role: "primary", metadata: null }],
      }),
      startTurn: async () => ({ turnRef: { threadId: "primary-new", turnId: "t-rebuilt" }, acceptedAt: Date.now() }),
      approve: async () => ({ acknowledged: true }),
      interrupt: async () => undefined,
      async *subscribe() {},
    });
    const rebuildingSupervisor = {
      ensureReadyOrRebuild: async () => ({
        primaryThread: { threadRef: newPrimary, role: "primary", metadata: null },
        threads: [{ threadRef: newPrimary, role: "primary", metadata: null }],
      }),
    } as never;

    const service = new MessageService(ctx.projects, ctx.sessions, ctx.threads, registry, rebuildingSupervisor, ctx.ledger, null);
    const accepted = await service.send(session.id, { content: [{ type: "text", text: "continue after rebuild" }] }, "idem-rebind");
    expect(accepted.threadRef.threadId).toBe("primary-new");
    expect(ctx.threads.getPrimary(session.id)?.threadRef.threadId).toBe("primary-new");

    // 验证房间 PDF 内联魔数核验：真 PDF 放行，HTML 伪装成 PDF 被拦截
    const realPdf = await verifyPdfStream(
      new WebReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from("%PDF-1.7\nbody"));
          controller.close();
        },
      }),
    );
    expect(realPdf.validPdf).toBe(true);

    const spoofedHtml = await verifyPdfStream(
      new WebReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from("<html><script>alert(1)</script></html>"));
          controller.close();
        },
      }),
    );
    expect(spoofedHtml.validPdf).toBe(false);
  });
});
