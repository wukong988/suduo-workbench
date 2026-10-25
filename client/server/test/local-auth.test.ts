import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, CodexTransportFactory, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { isLocalAuthNextPath, localAuthCookieName, localAuthLaunchPath, normalizeLocalAuthNextPath } from "@suduo/client-contracts";
import { cookieValues, LocalAuth, localAuthSetCookie } from "../src/infrastructure/http/local-auth.js";
import { ToolTokenRegistry } from "../src/infrastructure/mcp/tool-tokens.js";
import type { McpToolHost } from "../src/infrastructure/mcp/mcp-endpoint.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 本机接口凭口令（ADR-0026 第 2 条，技术设计 4.9 H2）。 */

const dirs: string[] = [];
const contexts: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = { threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-1" }, role: "primary", metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(): Promise<StartTurnResult> {
    return { turnRef: { threadId: "t-1", turnId: "turn-1" }, acceptedAt: 0 };
  }
  async approve() {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe() {}
}

const HOST = { host: "127.0.0.1:8787" };
const SAME_ORIGIN = { ...HOST, origin: "http://127.0.0.1:8787" };

function setup(options: { now?: () => number; logLines?: string[] } = {}) {
  const auth = new LocalAuth({ key: "test-key-0123456789", ...(options.now === undefined ? {} : { now: options.now }) });
  const context = createMinimalHttpContext(new IdleRuntime(), {
    localAuth: auth,
    ...(options.logLines === undefined ? {} : { logger: { level: "info", stream: { write: (line: string) => void options.logLines!.push(line) } } }),
  });
  contexts.push(context);
  writeFileSync(join(context.projectRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
  const bearer = { authorization: "Bearer test-key-0123456789" };
  const launch = async (next?: string) => {
    const minted = await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...SAME_ORIGIN, ...bearer } });
    expect(minted.statusCode).toBe(200);
    const code = minted.json<{ code: string; expiresInMs: number }>().code;
    return { code, response: await context.server.inject({ method: "GET", url: localAuthLaunchPath(code, next), headers: HOST }) };
  };
  return { auth, context, bearer, launch };
}

describe("LocalAuth", () => {
  it("口令文件 600、每次启动换新；启动码一次性、60 秒过期；口令按常量时间比较；会话 Cookie 按端口区分", () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-local-auth-"));
    dirs.push(dir);
    const file = join(dir, "secrets", "local-api.key");
    const first = LocalAuth.createWithKeyFile(file);
    const key = readFileSync(file, "utf8").trim();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    }
    expect(first.hasKey("Bearer " + key)).toBe(true);
    expect(first.hasKey("bearer  " + key + " ")).toBe(true);
    expect(first.hasKey("Bearer " + key.slice(1))).toBe(false);
    expect(first.hasKey(key)).toBe(false);
    expect(first.hasKey(undefined)).toBe(false);
    // 重启：口令换了，旧口令不再有效。
    const second = LocalAuth.createWithKeyFile(file);
    expect(readFileSync(file, "utf8").trim()).not.toBe(key);
    expect(second.hasKey("Bearer " + key)).toBe(false);

    let now = 1_000;
    const auth = new LocalAuth({ key: "k", now: () => now });
    const { code, expiresInMs } = auth.mintLaunchCode();
    expect(expiresInMs).toBe(60_000);
    const token = auth.exchange(code);
    expect(token).not.toBeNull();
    expect(auth.exchange(code)).toBeNull();
    expect(auth.hasSession(`${localAuthCookieName(8787)}=${token!}`, 8787)).toBe(true);
    // 只认本端口名下的 Cookie（同一台电脑上别的端口的本机服务的 Cookie 不读）。
    expect(auth.hasSession(`${localAuthCookieName(8788)}=${token!}`, 8787)).toBe(false);
    expect(auth.hasSession(`other=1; ${localAuthCookieName(8787)}=${token!}`, "8787")).toBe(true);
    expect(auth.hasSession(`${localAuthCookieName(8787)}=nope`, 8787)).toBe(false);
    const late = auth.mintLaunchCode().code;
    now += 60_001;
    expect(auth.exchange(late)).toBeNull();
    expect(auth.exchange("never-issued")).toBeNull();

    expect(localAuthSetCookie(8787, "tok")).toBe("suduo_session_8787=tok; HttpOnly; SameSite=Strict; Path=/");
    expect(cookieValues("a=1; b=2; b=3; b=", "b")).toEqual(["2", "3"]);
    expect(cookieValues(undefined, "b")).toEqual([]);
    // 同名的几个里任一有效即可（别人种的同名 Cookie 排在前面也不影响）。
    expect(auth.hasSession(`${localAuthCookieName(8787)}=planted; ${localAuthCookieName(8787)}=${token!}`, 8787)).toBe(true);
  });

  it("跳回地址只认本站相对路径", () => {
    for (const ok of ["/", "/sessions/abc", "/settings?tab=x#y"]) expect(isLocalAuthNextPath(ok)).toBe(true);
    for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "evil", "", "/a\nb", "/a\\b", "/\tx"]) expect(isLocalAuthNextPath(bad)).toBe(false);
    expect(localAuthLaunchPath("c", "//evil.test")).toBe("/auth/launch?code=c");
    expect(localAuthLaunchPath("c", "/")).toBe("/auth/launch?code=c");
    expect(localAuthLaunchPath("c", "/sessions/1")).toBe("/auth/launch?code=c&next=%2Fsessions%2F1");
    expect(normalizeLocalAuthNextPath("/中")).toBe("/%E4%B8%AD");
    expect(normalizeLocalAuthNextPath("/a/../b")).toBe("/b");
    expect(normalizeLocalAuthNextPath("//evil.test")).toBe("/");
    expect(normalizeLocalAuthNextPath(undefined)).toBe("/");
  });
});

describe("本机接口的口令守卫（HTTP）", () => {
  it("没口令：/api 回 401 LOCAL_AUTH_REQUIRED（读、写、伪造 Origin 都一样）；Host / Origin 检查仍在前", async () => {
    const { context } = setup();
    const read = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: HOST });
    expect(read.statusCode).toBe(401);
    expect(read.json()).toMatchObject({ error: { code: "LOCAL_AUTH_REQUIRED" } });
    const forged = await context.server.inject({ method: "POST", url: "/api/v1/approvals/x/decision", headers: { ...SAME_ORIGIN, "content-type": "application/json", "idempotency-key": "k-1" }, payload: "{}" });
    expect(forged.statusCode).toBe(401);
    expect(forged.json()).toMatchObject({ error: { code: "LOCAL_AUTH_REQUIRED" } });
    // 没带 Origin 的写请求照旧先被来源检查拒掉。
    expect((await context.server.inject({ method: "POST", url: "/api/v1/projects", headers: HOST, payload: {} })).json()).toMatchObject({ error: { code: "ORIGIN_REJECTED" } });
    // 编码过、大小写不同、多斜杠的路径：要么走到要口令的路由，要么落到静态页面 / 404，拿不到数据。
    for (const url of ["/%61pi/v1/projects", "/API/v1/projects", "//api/v1/projects", "/api/v1/projects/"]) {
      const response = await context.server.inject({ method: "GET", url, headers: HOST });
      expect(response.statusCode === 401 || response.statusCode === 404 || response.headers["content-type"]?.toString().startsWith("text/html")).toBe(true);
      expect(response.body).not.toContain('"items"');
    }
    // 自检页也要口令；页面脚本是静态资源，不要。
    expect((await context.server.inject({ method: "GET", url: "/doctor", headers: HOST })).statusCode).toBe(401);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/doctor", headers: HOST })).statusCode).toBe(401);
    expect((await context.server.inject({ method: "GET", url: "/doctor/client.js", headers: HOST })).statusCode).toBe(200);
  });

  it("/healthz、静态页面与 SPA 回退、口令状态不要口令", async () => {
    const { context } = setup();
    expect((await context.server.inject({ method: "GET", url: "/healthz", headers: HOST })).statusCode).toBe(200);
    for (const url of ["/", "/sessions/abc", "/settings/model"]) {
      const page = await context.server.inject({ method: "GET", url, headers: HOST });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("SuDuo");
    }
    const status = await context.server.inject({ method: "GET", url: "/api/v1/local-auth/status", headers: HOST });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ authenticated: false });
  });

  it("脚本口令（Bearer）通过；换启动码只认口令，Cookie 换不了", async () => {
    const { context, bearer, launch } = setup();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...HOST, ...bearer } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...HOST, authorization: "Bearer wrong" } })).statusCode).toBe(401);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/local-auth/status", headers: { ...HOST, ...bearer } })).json()).toEqual({ authenticated: true });
    const noKey = await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: SAME_ORIGIN });
    expect(noKey.statusCode).toBe(401);
    const { response } = await launch();
    const cookie = String(response.headers["set-cookie"]).split(";")[0]!;
    const withCookie = await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...SAME_ORIGIN, cookie } });
    expect(withCookie.statusCode).toBe(401);
    expect(withCookie.json()).toMatchObject({ error: { code: "LOCAL_AUTH_REQUIRED" } });
  });

  it("启动链接：发 HttpOnly + SameSite=Strict 的会话 Cookie 并跳回 next；码只能用一次；next 只认本站相对路径", async () => {
    const { context, launch } = setup();
    const { code, response } = await launch("/sessions/s-1?x=1");
    expect(response.statusCode).toBe(302);
    expect(response.headers["location"]).toBe("/sessions/s-1?x=1");
    expect(response.headers["cache-control"]).toBe("no-store");
    const setCookie = String(response.headers["set-cookie"]);
    expect(setCookie).toMatch(/^suduo_session_8787=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/$/);
    expect(setCookie).not.toMatch(/Expires|Max-Age/i);
    const cookie = setCookie.split(";")[0]!;
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...HOST, cookie } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/local-auth/status", headers: { ...HOST, cookie } })).json()).toEqual({ authenticated: true });
    // 同一台电脑上别的端口的服务：Cookie 名带端口，这个服务不读别的端口名下的。
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...HOST, cookie: cookie.replace("8787", "8788") } })).statusCode).toBe(401);
    // 用过的码再用：照样跳，但不发 Cookie。
    const reused = await context.server.inject({ method: "GET", url: `/auth/launch?code=${code}`, headers: HOST });
    expect(reused.statusCode).toBe(302);
    expect(reused.headers["location"]).toBe("/");
    expect(reused.headers["set-cookie"]).toBeUndefined();
    for (const next of ["//evil.test/x", "https://evil.test", "/\\evil.test", "javascript:alert(1)"]) {
      const fresh = await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...SAME_ORIGIN, authorization: "Bearer test-key-0123456789" } });
      const redirect = await context.server.inject({ method: "GET", url: `/auth/launch?code=${fresh.json<{ code: string }>().code}&next=${encodeURIComponent(next)}`, headers: HOST });
      expect(redirect.headers["location"]).toBe("/");
      expect(redirect.headers["set-cookie"]).toBeDefined();
    }
    expect((await context.server.inject({ method: "GET", url: "/auth/launch", headers: HOST })).headers["location"]).toBe("/");
    // 非 ASCII 的路径（复核：曾回 500）：规范化成百分号编码后跳回。
    const fresh = await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...SAME_ORIGIN, authorization: "Bearer test-key-0123456789" } });
    const unicode = await context.server.inject({ method: "GET", url: `/auth/launch?code=${fresh.json<{ code: string }>().code}&next=${encodeURIComponent("/需求/中 文?q=是#段")}`, headers: HOST });
    expect(unicode.statusCode).toBe(302);
    expect(unicode.headers["location"]).toBe("/%E9%9C%80%E6%B1%82/%E4%B8%AD%20%E6%96%87?q=%E6%98%AF#%E6%AE%B5");
    expect(unicode.headers["set-cookie"]).toBeDefined();
  });

  it("过期的启动码不发 Cookie", async () => {
    let now = 0;
    const { context, bearer } = setup({ now: () => now });
    const minted = await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...SAME_ORIGIN, ...bearer } });
    now += 61_000;
    const late = await context.server.inject({ method: "GET", url: `/auth/launch?code=${minted.json<{ code: string }>().code}`, headers: HOST });
    expect(late.statusCode).toBe(302);
    expect(late.headers["set-cookie"]).toBeUndefined();
  });

  it("请求日志里的启动码被抹掉；口令与 Cookie 不进日志", async () => {
    const logLines: string[] = [];
    const { launch, context } = setup({ logLines });
    const { code, response } = await launch();
    const cookie = String(response.headers["set-cookie"]).split(";")[0]!;
    await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...HOST, cookie } });
    const log = logLines.join("\n");
    expect(log).toContain("/auth/launch?code=<redacted>");
    expect(log).not.toContain(code);
    expect(log).not.toContain("test-key-0123456789");
    expect(log).not.toContain(cookie.split("=")[1]!);
  });

  it("项目文件原样返回时不跑脚本（同源页面带着 Cookie 能调接口）：sandbox + nosniff，PDF 只收紧资源加载", async () => {
    const { context, bearer } = setup();
    writeFileSync(join(context.projectRoot, "page.html"), "<script>fetch('/api/v1/settings')</script>");
    writeFileSync(join(context.projectRoot, "doc.pdf"), "%PDF-1.4\n");
    const created = await context.server.inject({ method: "POST", url: "/api/v1/projects", headers: { ...SAME_ORIGIN, ...bearer, "content-type": "application/json", "idempotency-key": "p-raw" }, payload: { rootPath: context.projectRoot } });
    expect(created.statusCode).toBe(201);
    const projectId = created.json<{ id: string }>().id;
    const html = await context.server.inject({ method: "GET", url: `/api/v1/projects/${projectId}/files/raw?path=page.html`, headers: { ...HOST, ...bearer } });
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-security-policy"]).toBe("sandbox");
    expect(html.headers["x-content-type-options"]).toBe("nosniff");
    const pdf = await context.server.inject({ method: "GET", url: `/api/v1/projects/${projectId}/files/raw?path=doc.pdf`, headers: { ...HOST, ...bearer } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-security-policy"]).toBe("default-src 'none'");
    expect((await context.server.inject({ method: "GET", url: `/api/v1/projects/${projectId}/files/raw?path=page.html`, headers: HOST })).statusCode).toBe(401);
  });

  it("/mcp 不受口令影响：照旧只认会话令牌", async () => {
    const tokens = new ToolTokenRegistry();
    const host: McpToolHost = { listTools: () => [], callTool: async () => ({ content: [], isError: false }) };
    const context = createMinimalHttpContext(new IdleRuntime(), { localAuth: new LocalAuth({ key: "k" }), toolMcp: { tokens, host, serverVersion: "test" } });
    contexts.push(context);
    const base = await context.listen();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const ok = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tokens.issue("session-1", [], 600)}`, "content-type": "application/json" }, body });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ result: { tools: [] } });
    // 本机口令不能当会话令牌用；没令牌时是 MCP 自己的拒绝，不是 LOCAL_AUTH_REQUIRED。
    const withKey = await fetch(base + "/mcp", { method: "POST", headers: { authorization: "Bearer k", "content-type": "application/json" }, body });
    expect(withKey.status).toBe(401);
    expect(await withKey.text()).not.toContain("LOCAL_AUTH_REQUIRED");
  });

  it("真实连接：实时事件（SSE）带 Cookie 连得上，不带回 401；Cookie 名带真实端口", async () => {
    const { context } = setup();
    const base = await context.listen();
    const port = new URL(base).port;
    const minted = await fetch(base + "/api/v1/local-auth/launch-codes", { method: "POST", headers: { origin: base, authorization: "Bearer test-key-0123456789" } });
    const launched = await fetch(base + localAuthLaunchPath(((await minted.json()) as { code: string }).code), { redirect: "manual" });
    expect(launched.status).toBe(302);
    const cookie = String(launched.headers.get("set-cookie")).split(";")[0]!;
    expect(cookie.startsWith(localAuthCookieName(port) + "=")).toBe(true);
    const created = await fetch(base + "/api/v1/projects", { method: "POST", headers: { cookie, origin: base, "content-type": "application/json", "idempotency-key": "p-1" }, body: JSON.stringify({ rootPath: context.projectRoot }) });
    expect(created.status).toBe(201);
    const project = (await created.json()) as { id: string };
    const session = await fetch(base + `/api/v1/projects/${project.id}/sessions`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json", "idempotency-key": "s-1" }, body: JSON.stringify({ title: "t" }) });
    const sessionId = ((await session.json()) as { id: string }).id;
    const abort = new AbortController();
    const unauthorized = await fetch(base + `/api/v1/sessions/${sessionId}/events`, { signal: abort.signal });
    expect(unauthorized.status).toBe(401);
    const stream = await fetch(base + `/api/v1/sessions/${sessionId}/events`, { headers: { cookie, accept: "text/event-stream" }, signal: abort.signal });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    abort.abort();
    await stream.body?.cancel().catch(() => undefined);
  });
});

describe("口令文件（经 createSuDuoApplication 装配）", () => {
  it("开始监听时才写口令文件；同一数据目录上端口被占、起不来的实例不覆盖运行中那个的口令", async () => {
    const root = mkdtempSync(join(tmpdir(), "suduo-local-key-"));
    dirs.push(root);
    const transport: CodexTransportFactory = { kind: "stdio", connect: async () => { throw new Error("Codex is not used in this test"); } };
    const make = () =>
      createSuDuoApplication({
        databasePath: join(root, "suduo.sqlite"),
        dataDir: root,
        settingsFile: join(root, "settings.json"),
        secretsFile: join(root, "secrets", "access.json"),
        codexHome: join(root, "codex-home"),
        codexBin: join(root, "no-such-codex"),
        runtimeTransport: transport,
        webRoot: root,
        prewarmAgents: false,
      });
    const running = make();
    contexts.push(running);
    expect(running.localApiKeyFile).toBe(join(root, "secrets", "local-api.key"));
    expect(existsSync(running.localApiKeyFile)).toBe(false);
    await running.server.listen({ host: "127.0.0.1", port: 0 });
    const port = (running.server.server.address() as { port: number }).port;
    const written = readFileSync(running.localApiKeyFile, "utf8").trim();
    expect(running.localAuthHeader().authorization).toBe("Bearer " + written);
    const ok = await fetch(`http://127.0.0.1:${String(port)}/api/v1/settings`, { headers: { authorization: "Bearer " + written } });
    expect(ok.status).toBe(200);

    const second = make();
    contexts.push(second);
    await expect(second.server.listen({ host: "127.0.0.1", port })).rejects.toThrow();
    expect(readFileSync(running.localApiKeyFile, "utf8").trim()).toBe(written);
  });
});

describe("讨论任务的数据目录边界（ADR-0026 R4）", () => {
  it("只会禁止访问项目以外目录的 Agent：项目目录包含数据目录或在数据目录里时不执行；Codex、Claude Code 不受影响", async () => {
    const { roomDataBoundaryProblem } = await import("../src/application/room-agent/data-boundary.js");
    const { messagesFor } = await import("../src/i18n/messages/index.js");
    const home = mkdtempSync(join(tmpdir(), "suduo-boundary-"));
    dirs.push(home);
    const dataDir = join(home, "Library", "Application Support", "SuDuo");
    const opencode = { id: "opencode", displayName: "OpenCode", channel: "acp" };
    const render = (text: ReturnType<typeof roomDataBoundaryProblem>) => (text === null ? null : typeof text === "string" ? text : text(messagesFor("zh-CN")));
    expect(render(roomDataBoundaryProblem(opencode, home, [dataDir]))).toContain("OpenCode");
    expect(render(roomDataBoundaryProblem(opencode, join(dataDir, "proj"), [dataDir]))).toContain(dataDir);
    expect(roomDataBoundaryProblem(opencode, join(home, "code", "proj"), [dataDir])).toBeNull();
    expect(roomDataBoundaryProblem(opencode, home + "-other", [home])).toBeNull();
    expect(roomDataBoundaryProblem({ id: "codex", displayName: "Codex", channel: "codex" }, home, [dataDir])).toBeNull();
    expect(roomDataBoundaryProblem({ id: "claude-code", displayName: "Claude Code", channel: "claude-sdk" }, home, [dataDir])).toBeNull();
    expect(roomDataBoundaryProblem(undefined, home, [dataDir])).toBeNull();
  });
});
