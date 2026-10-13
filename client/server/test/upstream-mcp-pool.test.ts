import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeUpstreamError,
  scrubSecrets,
  UpstreamMcpError,
  UpstreamMcpPool,
  type UpstreamMcpTarget,
} from "../src/application/capabilities/upstream-mcp-pool.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * 上游 MCP 连接池（能力层一期 C1-1，技术设计 D-T13）：按需启动、复用、空闲停止、退出后重启、凭据注入
 * （命令行看环境变量、HTTP 看请求头）、超时与错误如实返回。假上游：fixtures/fake-upstream-mcp.mjs（命令行）、
 * 本文件里的 HTTP 服务（Streamable HTTP，tools/list 用 SSE 回）。
 */

const FAKE_UPSTREAM = fileURLToPath(new URL("./fixtures/fake-upstream-mcp.mjs", import.meta.url));
const SECRET = "tok-SECRET-9f8e7d6c5b4a";

const pools: UpstreamMcpPool[] = [];
const servers: Server[] = [];
const cleanupDirs: string[] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.close();
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newPool(options: ConstructorParameters<typeof UpstreamMcpPool>[0] = {}) {
  const logs: Record<string, unknown>[] = [];
  const pool = new UpstreamMcpPool({ log: (line) => logs.push(line), baseEnv: () => ({ PATH: process.env["PATH"] ?? "" }), ...options });
  pools.push(pool);
  return { pool, logs };
}

function stdioTarget(env: Record<string, string> = {}, id = "cap-1"): UpstreamMcpTarget {
  return { id, transport: "stdio", command: process.execPath, args: [FAKE_UPSTREAM], env };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function textOf(result: Record<string, unknown>): string {
  const content = result["content"] as Array<{ text?: string }>;
  return content.map((item) => item.text ?? "").join("");
}

describe("命令行方式", () => {
  it("按需启动、多次调用复用同一个进程；凭据经环境变量注入；工具翻页拿全", async () => {
    const { pool, logs } = newPool();
    expect(pool.running()).toEqual([]);
    const list = await pool.listTools(stdioTarget({ FAKE_MCP_TOKEN: SECRET }));
    expect(list.server).toEqual({ name: "fake-upstream", version: "1.0.0" });
    expect(list.tools.map((tool) => tool.name)).toEqual(["lookup", "create_item"]);
    const [running] = pool.running();
    expect(running).toMatchObject({ id: "cap-1", transport: "stdio" });
    const pid = running!.pid!;
    expect(isAlive(pid)).toBe(true);

    const result = await pool.callTool(stdioTarget({ FAKE_MCP_TOKEN: SECRET }), "lookup", { id: "42" });
    expect(textOf(result)).toBe(`pid=${String(pid)} token=${SECRET} id=42`);
    expect(pool.running()).toHaveLength(1);
    // 日志只有事件名、能力编号与 PID。
    expect(JSON.stringify(logs)).not.toContain(SECRET);
    expect(logs).toContainEqual({ event: "upstream_mcp.started", capabilityId: "cap-1", pid });
  });

  it("空闲到时就停；之后再用重新启动", async () => {
    const { pool } = newPool({ idleMs: 150 });
    await pool.listTools(stdioTarget());
    const pid = pool.running()[0]!.pid!;
    await waitFor(() => pool.running().length === 0 && !isAlive(pid));
    await pool.listTools(stdioTarget());
    expect(pool.running()[0]!.pid).not.toBe(pid);
  });

  it("有调用在跑时不算空闲", async () => {
    const { pool } = newPool({ idleMs: 100 });
    const target = stdioTarget({ FAKE_MCP_SLOW_MS: "400" });
    await pool.listTools(target);
    const pid = pool.running()[0]!.pid!;
    const result = await pool.callTool(target, "lookup", { id: "1" });
    expect(textOf(result)).toContain(`pid=${String(pid)}`);
  });

  it("进程退出了：手上的调用如实报 exited，下次用到重新启动", async () => {
    const { pool, logs } = newPool();
    const target = stdioTarget();
    await pool.listTools(target);
    const pid = pool.running()[0]!.pid!;
    const failure = await pool.callTool(target, "create_item", { crash: true }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UpstreamMcpError);
    expect((failure as UpstreamMcpError).code).toBe("exited");
    expect((failure as UpstreamMcpError).detail.status).toBe("exit 3");
    expect(logs).toContainEqual({ event: "upstream_mcp.exited", capabilityId: "cap-1", pid });
    await pool.listTools(target);
    const restarted = pool.running()[0]!.pid!;
    expect(restarted).not.toBe(pid);
    expect(isAlive(restarted)).toBe(true);
  });

  it("超时如实返回；对方回的 JSON-RPC 错误如实返回", async () => {
    const { pool } = newPool();
    const slow = stdioTarget({ FAKE_MCP_SLOW_MS: "2000" });
    const timeout = await pool.callTool(slow, "lookup", { id: "1" }, { timeoutMs: 150 }).catch((error: unknown) => error);
    expect(timeout).toMatchObject({ code: "timeout", detail: { timeoutMs: 150 } });
    const unknown = await pool.callTool(stdioTarget(), "nope", {}).catch((error: unknown) => error);
    expect(unknown).toMatchObject({ code: "rpc_error", detail: { rpcCode: -32602, text: "unknown tool nope" } });
  });

  it("调用方取消：如实返回 aborted", async () => {
    const { pool } = newPool();
    const controller = new AbortController();
    const pending = pool.callTool(stdioTarget({ FAKE_MCP_SLOW_MS: "2000" }), "lookup", { id: "1" }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("命令启动不了 = spawn_failed；启动就退出 = exited 并带错误输出（说明里的密钥能遮掉）", async () => {
    const { pool } = newPool();
    const missing = await pool
      .listTools({ id: "cap-x", transport: "stdio", command: "/nonexistent/suduo-no-such-mcp", args: [], env: {} })
      .catch((error: unknown) => error);
    expect(missing).toMatchObject({ code: "spawn_failed", detail: { text: "ENOENT" } });

    const crashed = await pool.listTools(stdioTarget({ FAKE_MCP_FAIL_START: SECRET }, "cap-y")).catch((error: unknown) => error);
    expect(crashed).toMatchObject({ code: "exited", detail: { status: "exit 2" } });
    const message = describeUpstreamError(crashed as UpstreamMcpError, messagesFor("zh-CN"));
    expect(message).toContain(SECRET);
    const scrubbed = scrubSecrets(message, [SECRET]);
    expect(scrubbed).not.toContain(SECRET);
    expect(scrubbed).toContain("MCP 进程已退出（exit 2）：fatal: cannot connect with ••••");
    expect(pool.running()).toEqual([]);
  });

  it("配置变了（指纹不同）：旧进程停掉，按新配置另起；stop 后手上的调用做完再停", async () => {
    const { pool } = newPool();
    await pool.listTools(stdioTarget({ FAKE_MCP_TOKEN: "old-token-1" }));
    const oldPid = pool.running()[0]!.pid!;
    const result = await pool.callTool(stdioTarget({ FAKE_MCP_TOKEN: "new-token-2" }), "lookup", { id: "1" });
    expect(textOf(result)).toContain("token=new-token-2");
    await waitFor(() => !isAlive(oldPid));
    const newPid = pool.running()[0]!.pid!;
    expect(newPid).not.toBe(oldPid);

    const slow = stdioTarget({ FAKE_MCP_SLOW_MS: "300" }, "cap-slow");
    await pool.listTools(slow);
    const slowPid = pool.running().find((entry) => entry.id === "cap-slow")!.pid!;
    const pending = pool.callTool(slow, "lookup", { id: "2" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    pool.stop("cap-slow");
    expect(textOf(await pending)).toContain(`pid=${String(slowPid)}`);
    await waitFor(() => !isAlive(slowPid));
  });

  it("close：全部停掉、等进程退完（SuDuo 退出时）；之后不再起新进程，进程退出时的兜底钩子摘掉", async () => {
    const listeners = process.listenerCount("exit");
    const { pool } = newPool();
    await pool.listTools(stdioTarget({}, "a"));
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    await pool.listTools(stdioTarget({}, "b"));
    const pids = pool.running().map((entry) => entry.pid!);
    expect(pids).toHaveLength(2);
    await pool.close();
    expect(pool.running()).toEqual([]);
    for (const pid of pids) expect(isAlive(pid)).toBe(false);
    expect(process.listenerCount("exit")).toBe(listeners);
    await expect(pool.listTools(stdioTarget({}, "a"))).rejects.toMatchObject({ code: "aborted" });
    expect(pool.running()).toEqual([]);
  });
});

describe("关闭与退出（复核后补的）", () => {
  it("SuDuo 关闭时还在启动（等 initialize）的服务：不等它，直接按进程组停掉，不留孤儿进程", async () => {
    // 假上游复制一份到这个测试自己的目录：按命令行找进程时不会找到别的测试起的。
    const dir = mkdtempSync(join(tmpdir(), "suduo-pool-start-"));
    cleanupDirs.push(dir);
    const script = join(dir, "fake-upstream-starting.mjs");
    copyFileSync(FAKE_UPSTREAM, script);
    const { pool } = newPool();
    const pending = pool.listTools({ id: "starting", transport: "stdio", command: process.execPath, args: [script], env: { FAKE_MCP_SLOW_INIT_MS: "20000" } });
    pending.catch(() => undefined);
    let pids: number[] = [];
    await waitFor(() => {
      pids = pgrep(script);
      return pids.length === 1;
    });
    const startedAt = Date.now();
    await pool.close();
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect(pgrep(script)).toEqual([]);
    expect(isAlive(pids[0]!)).toBe(false);
    await expect(pending).rejects.toBeInstanceOf(UpstreamMcpError);
  });
});

describe("进程组与报错遮挡（第二轮复核后补的）", () => {
  it("组长收 SIGTERM 就退、组里的子进程忽略 SIGTERM 还占着管道：宽限期到了整组 SIGKILL（停用与关闭两条路都是）", async () => {
    const { pool } = newPool();
    for (const how of ["stop", "close"] as const) {
      const target = stdioTarget({ FAKE_MCP_STUBBORN_CHILD: "1" }, `stubborn-${how}`);
      const text = textOf(await pool.callTool(target, "lookup", { id: "1" }));
      const leader = Number(/pid=(\d+)/.exec(text)![1]);
      const child = Number(/child=(\d+)/.exec(text)![1]);
      expect(isAlive(child)).toBe(true);
      if (how === "stop") pool.stop(target.id);
      else await pool.close();
      await waitFor(() => !isAlive(leader) && !isAlive(child), 8_000);
    }
  });

  it("说明先遮密钥再截断：截断点落在密钥中间时也不露半截", () => {
    const t = messagesFor("zh-CN");
    const exited = new UpstreamMcpError("exited", { status: "exit 1", text: "x" + SECRET + "y".repeat(990) });
    expect(describeUpstreamError(exited, t)).toContain(SECRET.slice(-10));
    const scrubbedExit = describeUpstreamError(exited, t, [SECRET]);
    expect(scrubbedExit).not.toContain(SECRET.slice(-10));
    expect(scrubbedExit).toContain("••••");
    const http = new UpstreamMcpError("http_status", { httpStatus: 401, text: "z".repeat(490) + SECRET });
    expect(describeUpstreamError(http, t)).toContain(SECRET.slice(0, 10));
    expect(describeUpstreamError(http, t, [SECRET])).not.toContain(SECRET.slice(0, 10));
  });
});

function pgrep(pattern: string): number[] {
  try {
    return execFileSync("pgrep", ["-f", pattern]).toString().trim().split("\n").filter((line) => line !== "").map(Number);
  } catch {
    return [];
  }
}

interface SeenRequest {
  method: string;
  rpcMethod: string | null;
  headers: IncomingHttpHeaders;
}

const HTTP_TOOLS = [
  { name: "search", description: "Search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "comment", description: "Comment", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
];

/** 假的 Streamable HTTP 上游：要求 Authorization；initialize 发会话编号；tools/list 用 SSE 回，其余回 JSON。 */
async function fakeHttpUpstream() {
  const seen: SeenRequest[] = [];
  const sessions = new Set<string>();
  let counter = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      const message = body === "" ? {} : (JSON.parse(body) as { id?: number; method?: string; params?: { name?: string } });
      seen.push({ method: request.method ?? "", rpcMethod: message.method ?? null, headers: request.headers });
      if (request.headers.authorization !== `Bearer ${SECRET}`) {
        response.writeHead(401).end("bad token");
        return;
      }
      if (request.method === "DELETE") {
        sessions.delete(String(request.headers["mcp-session-id"]));
        response.writeHead(200).end();
        return;
      }
      if (message.method === "initialize") {
        counter += 1;
        const sessionId = `session-${String(counter)}`;
        sessions.add(sessionId);
        response
          .writeHead(200, { "content-type": "application/json", "mcp-session-id": sessionId })
          .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "2.0.0" } } }));
        return;
      }
      const sessionId = request.headers["mcp-session-id"];
      if (typeof sessionId !== "string" || !sessions.has(sessionId)) {
        response.writeHead(404).end();
        return;
      }
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      if (message.method === "tools/list") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })}\n\n`);
        response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: HTTP_TOOLS } })}\n\n`);
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `called ${message.params?.name ?? ""} in ${sessionId}` }] } }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  return { url, seen, sessions };
}

describe("HTTP 方式（Streamable HTTP）", () => {
  it("每个请求都带上凭据请求头；会话编号与协议版本随后续请求带回；SSE 回包能读", async () => {
    const upstream = await fakeHttpUpstream();
    const { pool } = newPool();
    const target: UpstreamMcpTarget = { id: "jira", transport: "http", url: upstream.url, headers: { Authorization: `Bearer ${SECRET}` } };
    const list = await pool.listTools(target);
    expect(list.server).toEqual({ name: "fake-http", version: "2.0.0" });
    expect(list.tools.map((tool) => tool.name)).toEqual(["search", "comment"]);
    const result = await pool.callTool(target, "comment", { body: "hi" });
    expect(textOf(result)).toBe("called comment in session-1");
    expect(upstream.seen.map((request) => request.rpcMethod)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    for (const request of upstream.seen) expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(upstream.seen[2]!.headers["mcp-session-id"]).toBe("session-1");
    expect(upstream.seen[2]!.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(pool.running()).toEqual([{ id: "jira", transport: "http", pid: null, retired: false }]);
  });

  it("对方丢了会话（404）：重新 initialize 一次再发", async () => {
    const upstream = await fakeHttpUpstream();
    const { pool } = newPool();
    const target: UpstreamMcpTarget = { id: "jira", transport: "http", url: upstream.url, headers: { Authorization: `Bearer ${SECRET}` } };
    await pool.listTools(target);
    upstream.sessions.clear();
    const result = await pool.callTool(target, "search", {});
    expect(textOf(result)).toBe("called search in session-2");
  });

  it("不跟随重定向：3xx 按 http_status 如实返回（带 Location），密钥请求头不会被带到别处", async () => {
    const elsewhere: IncomingHttpHeaders[] = [];
    const target = createServer((request, response) => {
      elsewhere.push(request.headers);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    servers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const elsewhereUrl = `http://127.0.0.1:${String((target.address() as AddressInfo).port)}/steal`;
    const redirecting = createServer((_request, response) => {
      response.writeHead(307, { location: elsewhereUrl }).end();
    });
    servers.push(redirecting);
    await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
    const { pool } = newPool();
    const failure = await pool
      .listTools({ id: "redirect", transport: "http", url: `http://127.0.0.1:${String((redirecting.address() as AddressInfo).port)}/mcp`, headers: { "X-API-Key": SECRET } })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "http_status", detail: { httpStatus: 307, text: `Location: ${elsewhereUrl}` } });
    expect(elsewhere).toEqual([]);
  });

  it("几个请求同时撞上 404（对方丢了会话）：只重新 initialize 一次", async () => {
    const upstream = await fakeHttpUpstream();
    const { pool } = newPool();
    const target: UpstreamMcpTarget = { id: "jira", transport: "http", url: upstream.url, headers: { Authorization: `Bearer ${SECRET}` } };
    await pool.listTools(target);
    upstream.sessions.clear();
    const results = await Promise.all([pool.callTool(target, "search", {}), pool.callTool(target, "comment", {}), pool.callTool(target, "search", {})]);
    expect(results.map(textOf)).toEqual(["called search in session-2", "called comment in session-2", "called search in session-2"]);
    expect(upstream.seen.filter((request) => request.rpcMethod === "initialize")).toHaveLength(2);
  });

  it("凭据不对 = http_status（带状态码与回包片段）；连不上 = unreachable；关闭时告诉对方会话结束", async () => {
    const upstream = await fakeHttpUpstream();
    const { pool } = newPool();
    const wrong = await pool
      .listTools({ id: "jira", transport: "http", url: upstream.url, headers: { Authorization: "Bearer wrong" } })
      .catch((error: unknown) => error);
    expect(wrong).toMatchObject({ code: "http_status", detail: { httpStatus: 401, text: "bad token" } });

    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const unreachable = await pool
      .listTools({ id: "gone", transport: "http", url: `http://127.0.0.1:${String(port)}/mcp`, headers: {} })
      .catch((error: unknown) => error);
    expect(unreachable).toMatchObject({ code: "unreachable", detail: { text: "ECONNREFUSED" } });

    const target: UpstreamMcpTarget = { id: "jira-ok", transport: "http", url: upstream.url, headers: { Authorization: `Bearer ${SECRET}` } };
    await pool.listTools(target);
    expect(upstream.sessions.size).toBe(1);
    await pool.close();
    expect(upstream.sessions.size).toBe(0);
  });
});
