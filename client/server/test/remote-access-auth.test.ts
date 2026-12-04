import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  CodexTransportFactory,
  RemoteAccessActivity,
  RemoteDevicesResponse,
  RemotePairingCodeResponse,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import {
  REMOTE_DEVICE_COOKIE,
  REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS,
  REMOTE_PAIR_PATH,
  REMOTE_PAIRING_CODE_TTL_MS,
} from "@suduo/client-contracts";
import {
  REMOTE_DEVICES_FILE,
  REMOTE_DEVICE_COOKIE_RENEW_MS,
  RemoteDeviceService,
  deviceNameFromUserAgent,
} from "../src/application/remote-access/remote-devices.js";
import { removeStaleTempFiles } from "../src/application/secrets/local-secret-store.js";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import { LoopbackGuard } from "../src/infrastructure/http/loopback-guard.js";
import { renderRemotePairInvalidPage, renderRemotePairPage } from "../src/infrastructure/http/remote-pair-page.js";
import type { McpToolHost } from "../src/infrastructure/mcp/mcp-endpoint.js";
import { ToolTokenRegistry } from "../src/infrastructure/mcp/tool-tokens.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

const dirs: string[] = [];
const contexts: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) {
    await context.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = {
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-1" },
      role: "primary",
      metadata: {},
    };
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

const LOCAL_HOST = { host: "127.0.0.1:8787" };
const LOCAL_WRITE = { ...LOCAL_HOST, origin: "http://127.0.0.1:8787" };
const REMOTE_DOMAIN = "su.example.test";
const REMOTE_HOST = { host: REMOTE_DOMAIN };
const REMOTE_WRITE = { ...REMOTE_HOST, origin: `https://${REMOTE_DOMAIN}` };

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function setupRemoteHttp(options: {
  initialRemoteHost?: string | null;
  now?: () => number;
  logLines?: string[];
  withMcp?: boolean;
  registerAdminStubs?: boolean;
} = {}) {
  let activeRemoteHost: string | null =
    options.initialRemoteHost === undefined ? REMOTE_DOMAIN : options.initialRemoteHost;
  const remoteHost = () => activeRemoteHost;
  const secretsDir = createTempDir("suduo-remote-secrets-");
  const devicesFile = join(secretsDir, REMOTE_DEVICES_FILE);
  const remoteDevices = new RemoteDeviceService({
    filePath: devicesFile,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const localAuth = new LocalAuth({
    key: "local-secret-key-0123456789",
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const tokens = options.withMcp ? new ToolTokenRegistry() : null;
  const host: McpToolHost = {
    listTools: () => [],
    callTool: async () => ({ content: [], isError: false }),
  };

  const context = createMinimalHttpContext(new IdleRuntime(), {
    requestGuard: new LoopbackGuard({ remoteHost }),
    localAuth,
    remoteDevices,
    remoteHost,
    ...(tokens === null ? {} : { toolMcp: { tokens, host, serverVersion: "test" } }),
    ...(options.logLines === undefined
      ? {}
      : {
          logger: {
            level: "info",
            stream: { write: (line: string) => void options.logLines!.push(line) },
          },
        }),
  });
  contexts.push(context);
  writeFileSync(join(context.projectRoot, "index.html"), "<!doctype html><title>SuDuo</title>");

  if (options.registerAdminStubs) {
    context.server.put("/api/v1/remote-access/enabled", async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (body["fail"] === true) {
        return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: "bad", requestId: request.id } });
      }
      return { enabled: Boolean(body["enabled"]) };
    });
    context.server.post("/api/v1/remote-access/cloudflare/login", async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (body["fail"] === true) {
        return reply.code(500).send({ error: { code: "RUNTIME_REQUEST_FAILED", message: "boom", requestId: request.id } });
      }
      return { ok: true };
    });
    context.server.post("/api/v1/remote-access/tunnel", async (request) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      return { hostname: body["hostname"] ?? null };
    });
    context.server.delete("/api/v1/remote-access/cloudflare", async () => ({ unbound: true }));
    context.server.put("/api/v1/remote-access/cloudflared", async () => ({ saved: true }));
  }

  const localBearer = { authorization: "Bearer local-secret-key-0123456789" };

  async function pairDevice(
    userAgent = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    initiatorHeaders?: Record<string, string>,
    customName?: string,
  ): Promise<{ code: string; token: string; cookie: string; setCookie: string }> {
    const minted = await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: initiatorHeaders ?? { ...LOCAL_WRITE, ...localBearer },
    });
    expect(minted.statusCode).toBe(200);
    const { url } = minted.json<RemotePairingCodeResponse>();
    const parsed = new URL(url);
    const code = parsed.searchParams.get("code")!;
    const form = new URLSearchParams({ code });
    if (customName !== undefined) {
      form.set("name", customName);
    }
    const paired = await context.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: {
        ...REMOTE_WRITE,
        "user-agent": userAgent,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: form.toString(),
    });
    expect(paired.statusCode).toBe(303);
    const setCookie = String(paired.headers["set-cookie"]);
    const cookie = setCookie.split(";")[0]!;
    const token = cookie.slice(`${REMOTE_DEVICE_COOKIE}=`.length);
    return { code, token, cookie, setCookie };
  }

  return {
    context,
    remoteDevices,
    localAuth,
    localBearer,
    devicesFile,
    secretsDir,
    tokens,
    setRemoteHost: (next: string | null) => {
      activeRemoteHost = next;
    },
    pairDevice,
  };
}

describe("LoopbackGuard 远程域名放行与 Origin 校验", () => {
  it("remoteHost 为 null 时拒绝隧道域名；开启时只放行该域名（空端口或 443），拒绝其它域名与奇怪端口", async () => {
    const { context, setRemoteHost } = setupRemoteHttp({ initialRemoteHost: null });

    const whenOff = await context.server.inject({ method: "GET", url: "/healthz", headers: REMOTE_HOST });
    expect(whenOff.statusCode).toBe(403);
    expect(whenOff.json()).toMatchObject({ error: { code: "ORIGIN_REJECTED" } });

    setRemoteHost(REMOTE_DOMAIN);

    expect((await context.server.inject({ method: "GET", url: "/healthz", headers: { host: REMOTE_DOMAIN } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/healthz", headers: { host: REMOTE_DOMAIN.toUpperCase() } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/healthz", headers: { host: `${REMOTE_DOMAIN}:443` } })).statusCode).toBe(200);

    for (const badHost of ["other.example.test", `${REMOTE_DOMAIN}:8080`, `${REMOTE_DOMAIN}:80`, `sub.${REMOTE_DOMAIN}`]) {
      const res = await context.server.inject({ method: "GET", url: "/healthz", headers: { host: badHost } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: "ORIGIN_REJECTED" } });
    }
  });

  it("严格校验 Host 头：带 @、路径、查询串、空白的畸形 Host 一律 403 ORIGIN_REJECTED", async () => {
    const { context } = setupRemoteHttp();
    const malformedHosts = [
      `${REMOTE_DOMAIN}@127.0.0.1:8787`,
      "user@localhost:8787",
      "127.0.0.1:8787/path",
      "127.0.0.1:8787?foo=1",
      "127.0.0.1:8787#frag",
      " 127.0.0.1:8787",
      "127.0.0.1:8787 ",
      "   ",
      "127.0.0.1:123456",
      "127.0.0.1:",
    ];
    for (const badHost of malformedHosts) {
      const res = await context.server.inject({
        method: "GET",
        url: "/healthz",
        headers: { host: badHost },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({
        error: { code: "ORIGIN_REJECTED", message: "Host 请求头无效" },
      });
    }
  });

  it("远程写请求 Origin 必须正好是 https://<域名>，其它形式一律 403 ORIGIN_REJECTED", async () => {
    const { context, pairDevice } = setupRemoteHttp();
    const { cookie } = await pairDevice();

    const ok = await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...REMOTE_WRITE, cookie },
    });
    expect(ok.statusCode).toBe(200);

    const badOrigins: Array<string | undefined> = [
      `http://${REMOTE_DOMAIN}`,
      `https://${REMOTE_DOMAIN}:443`,
      `https://${REMOTE_DOMAIN}:8080`,
      "https://other.example.test",
      `https://${REMOTE_DOMAIN}/`,
      "null",
      undefined,
    ];
    for (const origin of badOrigins) {
      const headers: Record<string, string> = { ...REMOTE_HOST, cookie };
      if (origin !== undefined) headers["origin"] = origin;
      const res = await context.server.inject({
        method: "POST",
        url: "/api/v1/remote-access/pairing-codes",
        headers,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: "ORIGIN_REJECTED" } });
    }
  });

  it("本机请求行为完全不变", async () => {
    const { context, localBearer } = setupRemoteHttp();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...LOCAL_HOST, ...localBearer } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "POST", url: "/api/v1/projects", headers: LOCAL_HOST, payload: {} })).json()).toMatchObject({
      error: { code: "ORIGIN_REJECTED" },
    });
    expect(
      (await context.server.inject({ method: "POST", url: "/api/v1/projects", headers: { ...LOCAL_HOST, origin: `https://${REMOTE_DOMAIN}` }, payload: {} })).statusCode,
    ).toBe(403);
  });
});

describe("远程口令与路由隔离", () => {
  it("远程 /api 与 /doctor 只认 suduo_device；本机 Cookie 与 Bearer 一律 401 REMOTE_DEVICE_REQUIRED", async () => {
    const { context, localBearer, pairDevice, remoteDevices } = setupRemoteHttp();

    // 换一个有效的本机会话 Cookie
    const launchCode = (
      await context.server.inject({
        method: "POST",
        url: "/api/v1/local-auth/launch-codes",
        headers: { ...LOCAL_WRITE, ...localBearer },
      })
    ).json<{ code: string }>().code;
    const launched = await context.server.inject({
      method: "GET",
      url: `/auth/launch?code=${launchCode}`,
      headers: LOCAL_HOST,
    });
    const localSessionCookie = String(launched.headers["set-cookie"]).split(";")[0]!;
    // 确认本机 Cookie 和 Bearer 在本机确实有效
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...LOCAL_HOST, cookie: localSessionCookie } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...LOCAL_HOST, ...localBearer } })).statusCode).toBe(200);

    // 远程无凭据 → 401 REMOTE_DEVICE_REQUIRED（支持中英双语）
    const noCred = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: REMOTE_HOST });
    expect(noCred.statusCode).toBe(401);
    expect(noCred.json()).toMatchObject({ error: { code: "REMOTE_DEVICE_REQUIRED" } });

    const noCredEn = await context.server.inject({
      method: "GET",
      url: "/api/v1/projects",
      headers: { ...REMOTE_HOST, "x-suduo-locale": "en" },
    });
    expect(noCredEn.statusCode).toBe(401);
    expect(noCredEn.json<{ error: { code: string; message: string } }>().error.message).toContain("paired");

    // 远程 /doctor 无凭据 → 401 REMOTE_DEVICE_REQUIRED
    const doctorNoCred = await context.server.inject({ method: "GET", url: "/doctor", headers: REMOTE_HOST });
    expect(doctorNoCred.statusCode).toBe(401);
    expect(doctorNoCred.json()).toMatchObject({ error: { code: "REMOTE_DEVICE_REQUIRED" } });

    // 远程带有效本机 Bearer → 仍 401 REMOTE_DEVICE_REQUIRED
    const withBearer = await context.server.inject({
      method: "GET",
      url: "/api/v1/projects",
      headers: { ...REMOTE_HOST, ...localBearer },
    });
    expect(withBearer.statusCode).toBe(401);
    expect(withBearer.json()).toMatchObject({ error: { code: "REMOTE_DEVICE_REQUIRED" } });

    // 远程带有效本机会话 Cookie → 仍 401 REMOTE_DEVICE_REQUIRED
    const withLocalCookie = await context.server.inject({
      method: "GET",
      url: "/api/v1/projects",
      headers: { ...REMOTE_HOST, cookie: localSessionCookie },
    });
    expect(withLocalCookie.statusCode).toBe(401);
    expect(withLocalCookie.json()).toMatchObject({ error: { code: "REMOTE_DEVICE_REQUIRED" } });

    // 远程口令状态：未配对为 false（即使带本机 Bearer / Cookie）
    expect(
      (await context.server.inject({ method: "GET", url: "/api/v1/local-auth/status", headers: { ...REMOTE_HOST, ...localBearer, cookie: localSessionCookie } })).json(),
    ).toEqual({ authenticated: false });

    // 有效设备凭据通过 /api、/doctor 和 status
    const { cookie } = await pairDevice();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/doctor", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/local-auth/status", headers: { ...REMOTE_HOST, cookie } })).json()).toEqual({ authenticated: true });

    // 移除设备后 → 401
    const devices = (await context.server.inject({ method: "GET", url: "/api/v1/remote-access/devices", headers: { ...REMOTE_HOST, cookie } })).json<RemoteDevicesResponse>();
    expect(devices.devices).toHaveLength(1);
    const del = await context.server.inject({
      method: "DELETE",
      url: `/api/v1/remote-access/devices/${devices.devices[0]!.id}`,
      headers: { ...REMOTE_WRITE, cookie },
    });
    expect(del.statusCode).toBe(204);
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(401);

    // clearAll() 后所有设备与配对码失效
    const second = await pairDevice();
    const pending = (
      await context.server.inject({
        method: "POST",
        url: "/api/v1/remote-access/pairing-codes",
        headers: { ...LOCAL_WRITE, ...localBearer },
      })
    ).json<RemotePairingCodeResponse>();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie: second.cookie } })).statusCode).toBe(200);
    remoteDevices.clearAll();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie: second.cookie } })).statusCode).toBe(401);
    const parsedPending = new URL(pending.url);
    const pendingCode = parsedPending.searchParams.get("code")!;
    const afterClear = await context.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: { ...REMOTE_WRITE, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ code: pendingCode }).toString(),
    });
    expect(afterClear.statusCode).toBe(303);
    expect(afterClear.headers["set-cookie"]).toBeUndefined();
  });

  it("远程 /auth/launch 与 launch-codes 404；本机 /auth/pair GET/POST 均 404；静态页和 /healthz 远程不要凭据；/mcp GET/POST/DELETE 远程均 403", async () => {
    const { context, localBearer, pairDevice, tokens } = setupRemoteHttp({ withMcp: true });
    const { cookie } = await pairDevice();

    // 远程 /auth/launch 与 launch-codes → 404（带不带凭据都一样）
    expect((await context.server.inject({ method: "GET", url: "/auth/launch?code=abc", headers: REMOTE_HOST })).statusCode).toBe(404);
    expect((await context.server.inject({ method: "GET", url: "/auth/launch?code=abc", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(404);
    expect((await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...REMOTE_WRITE, ...localBearer } })).statusCode).toBe(404);
    expect((await context.server.inject({ method: "POST", url: "/api/v1/local-auth/launch-codes", headers: { ...REMOTE_WRITE, cookie } })).statusCode).toBe(404);

    // 本机 /auth/pair GET 与 POST → 404
    expect((await context.server.inject({ method: "GET", url: `${REMOTE_PAIR_PATH}?code=abc`, headers: LOCAL_HOST })).statusCode).toBe(404);
    expect(
      (
        await context.server.inject({
          method: "POST",
          url: REMOTE_PAIR_PATH,
          headers: { ...LOCAL_WRITE, "content-type": "application/x-www-form-urlencoded" },
          payload: "code=abc",
        })
      ).statusCode,
    ).toBe(404);

    // 静态页面与 /healthz 远程不要凭据
    expect((await context.server.inject({ method: "GET", url: "/healthz", headers: REMOTE_HOST })).statusCode).toBe(200);
    for (const pageUrl of ["/", "/sessions/abc", "/settings/remote"]) {
      const page = await context.server.inject({ method: "GET", url: pageUrl, headers: REMOTE_HOST });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("SuDuo");
    }

    // /mcp 远程 POST / GET / DELETE 以及畸形 Host 均 403；本机照常
    const mcpToken = tokens!.issue("session-1", [], 600);
    const mcpBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const remoteMcp = await context.server.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...REMOTE_HOST, authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: mcpBody,
    });
    expect(remoteMcp.statusCode).toBe(403);
    expect((await context.server.inject({ method: "GET", url: "/mcp", headers: REMOTE_HOST })).statusCode).toBe(403);
    expect((await context.server.inject({ method: "DELETE", url: "/mcp", headers: REMOTE_HOST })).statusCode).toBe(403);
    expect(
      (
        await context.server.inject({
          method: "GET",
          url: "/mcp",
          headers: { host: `${REMOTE_DOMAIN}@127.0.0.1:8787` },
        })
      ).statusCode,
    ).toBe(403);

    const localMcp = await context.server.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...LOCAL_HOST, authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: mcpBody,
    });
    expect(localMcp.statusCode).toBe(200);
    expect((await context.server.inject({ method: "GET", url: "/mcp", headers: LOCAL_HOST })).statusCode).toBe(405);
    expect((await context.server.inject({ method: "DELETE", url: "/mcp", headers: LOCAL_HOST })).statusCode).toBe(200);
  });
});

describe("配对码生命周期、两步配对页、Cookie 属性、日志脱敏与存储安全", () => {
  it("GET /auth/pair 不消耗码、返回中英文转义表单页；POST 校验 Origin、支持自定义设备名并 303 到 /；其余路由 urlencoded 仍 415", async () => {
    const { context, localBearer, remoteDevices } = setupRemoteHttp();

    const minted = await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...localBearer },
    });
    const code = new URL(minted.json<RemotePairingCodeResponse>().url).searchParams.get("code")!;

    // GET 多次（模拟聊天软件链接预览）都不消耗配对码、不发 Cookie、无脚本
    const preview1 = await context.server.inject({
      method: "GET",
      url: `${REMOTE_PAIR_PATH}?code=${encodeURIComponent(code)}`,
      headers: {
        ...REMOTE_HOST,
        "user-agent":
          "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      },
    });
    expect(preview1.statusCode).toBe(200);
    expect(preview1.headers["content-type"]).toContain("text/html");
    expect(preview1.headers["cache-control"]).toBe("no-store");
    expect(preview1.headers["referrer-policy"]).toBe("same-origin");
    expect(preview1.headers["set-cookie"]).toBeUndefined();
    expect(preview1.body).toContain("配对这台设备");
    expect(preview1.body).toContain("配对后，这台设备可以完整使用 Mac 上的 SuDuo。");
    expect(preview1.body).toContain("设备名称");
    expect(preview1.body).toContain('method="post" action="/auth/pair"');
    expect(preview1.body).toContain('maxlength="60"');
    expect(preview1.body).toContain('value="iPad · Safari"');
    expect(preview1.body).not.toContain("<script");

    // 有效码英文确认页，且不消耗码
    const previewEn = await context.server.inject({
      method: "GET",
      url: `${REMOTE_PAIR_PATH}?code=${encodeURIComponent(code)}&locale=en`,
      headers: { ...REMOTE_HOST, "user-agent": "curl/8.0" },
    });
    expect(previewEn.statusCode).toBe(200);
    expect(previewEn.body).toContain("Pair this device");
    expect(previewEn.body).toContain('value="Unknown device"');
    expect(previewEn.body).not.toContain("<script");

    // 错码（含 XSS 片段）GET 返回失效说明页（无表单、无脚本），且不影响有效码继续使用
    const xssCode = '"><script>alert(1)</script>';
    const invalidXss = await context.server.inject({
      method: "GET",
      url: `${REMOTE_PAIR_PATH}?code=${encodeURIComponent(xssCode)}&locale=en`,
      headers: { ...REMOTE_HOST, "user-agent": "curl/8.0" },
    });
    expect(invalidXss.statusCode).toBe(200);
    expect(invalidXss.headers["cache-control"]).toBe("no-store");
    expect(invalidXss.headers["referrer-policy"]).toBe("same-origin");
    expect(invalidXss.headers["content-security-policy"]).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    );
    expect(invalidXss.body).toContain("Pairing code expired");
    expect(invalidXss.body).not.toContain("<form");
    expect(invalidXss.body).not.toContain("<script");

    // HTML 转义：确认页模板与失效页模板都安全转义特殊字符
    const escapedConfirm = renderRemotePairPage({
      code: xssCode,
      defaultDeviceName: '<img src=x onerror="alert(1)">',
      locale: "en",
    });
    expect(escapedConfirm).not.toContain("<script>");
    expect(escapedConfirm).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(escapedConfirm).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    const invalidZhHtml = renderRemotePairInvalidPage({ locale: "zh-CN" });
    expect(invalidZhHtml).toContain("配对码已失效");
    expect(invalidZhHtml).not.toContain("<form");
    expect(invalidZhHtml).not.toContain("<script");

    // POST 缺 Origin 或错 Origin → 403，且不消耗码
    for (const badOrigin of [undefined, `http://${REMOTE_DOMAIN}`, "https://evil.example"]) {
      const headers: Record<string, string> = {
        ...REMOTE_HOST,
        "content-type": "application/x-www-form-urlencoded",
      };
      if (badOrigin !== undefined) headers["origin"] = badOrigin;
      const rejected = await context.server.inject({
        method: "POST",
        url: REMOTE_PAIR_PATH,
        headers,
        payload: new URLSearchParams({ code, name: "Bad" }).toString(),
      });
      expect(rejected.statusCode).toBe(403);
      expect(rejected.json()).toMatchObject({ error: { code: "ORIGIN_REJECTED" } });
    }

    // 真正 POST 提交带自定义设备名（超过 60 字截断、去首尾空白）→ 成功兑换
    const longCustomName = "  " + "我".repeat(70) + "  ";
    const confirmed = await context.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: { ...REMOTE_WRITE, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ code, name: longCustomName }).toString(),
    });
    expect(confirmed.statusCode).toBe(303);
    expect(confirmed.headers["location"]).toBe("/");
    expect(confirmed.headers["cache-control"]).toBe("no-store");
    expect(confirmed.headers["referrer-policy"]).toBe("no-referrer");
    expect(confirmed.headers["set-cookie"]).toBeDefined();
    expect(remoteDevices.list(null).devices[0]!.name).toBe("我".repeat(60));

    // 自定义名为空/纯空白时回落到 User-Agent 推导名
    const minted2 = await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...localBearer },
    });
    const code2 = new URL(minted2.json<RemotePairingCodeResponse>().url).searchParams.get("code")!;
    const fallbackNameRes = await context.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1",
      },
      payload: new URLSearchParams({ code: code2, name: "   " }).toString(),
    });
    expect(fallbackNameRes.statusCode).toBe(303);
    expect(remoteDevices.list(null).devices[1]!.name).toBe("iPhone · Safari");

    // 其余路由收到 application/x-www-form-urlencoded 仍是 415
    const otherRoute = await context.server.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: {
        ...LOCAL_WRITE,
        ...localBearer,
        "content-type": "application/x-www-form-urlencoded",
        "idempotency-key": "urlencoded-check",
      },
      payload: "name=test&rootPath=/tmp",
    });
    expect(otherRoute.statusCode).toBe(415);
  });

  it("配对码 5 分钟过期、一次性、生成新码作废旧码；Set-Cookie 属性完整且 303 到 /", async () => {
    let now = 1_700_000_000_000;
    const { context, localBearer } = setupRemoteHttp({ now: () => now });

    const mint = async () => {
      const res = await context.server.inject({
        method: "POST",
        url: "/api/v1/remote-access/pairing-codes",
        headers: { ...LOCAL_WRITE, ...localBearer },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<RemotePairingCodeResponse>();
      expect(body.expiresAt).toBe(new Date(now + REMOTE_PAIRING_CODE_TTL_MS).toISOString());
      return new URL(body.url).searchParams.get("code")!;
    };

    const submitPair = (code: string, extraHeaders: Record<string, string> = {}) =>
      context.server.inject({
        method: "POST",
        url: REMOTE_PAIR_PATH,
        headers: {
          ...REMOTE_WRITE,
          "content-type": "application/x-www-form-urlencoded",
          ...extraHeaders,
        },
        payload: new URLSearchParams({ code }).toString(),
      });

    // 生成新码后旧码作废
    const oldCode = await mint();
    const freshCode = await mint();
    const oldAttempt = await submitPair(oldCode);
    expect(oldAttempt.statusCode).toBe(303);
    expect(oldAttempt.headers["location"]).toBe("/");
    expect(oldAttempt.headers["cache-control"]).toBe("no-store");
    expect(oldAttempt.headers["referrer-policy"]).toBe("no-referrer");
    expect(oldAttempt.headers["set-cookie"]).toBeUndefined();

    // 新码成功兑换，Set-Cookie 属性严格一致
    const ok = await submitPair(freshCode, {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    expect(ok.statusCode).toBe(303);
    expect(ok.headers["location"]).toBe("/");
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.headers["referrer-policy"]).toBe("no-referrer");
    const setCookie = String(ok.headers["set-cookie"]);
    expect(setCookie).toMatch(
      new RegExp(
        `^${REMOTE_DEVICE_COOKIE}=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${String(REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS)}$`,
      ),
    );

    // 同一码只能用一次
    const reused = await submitPair(freshCode);
    expect(reused.statusCode).toBe(303);
    expect(reused.headers["location"]).toBe("/");
    expect(reused.headers["set-cookie"]).toBeUndefined();

    // 5 分钟过期
    const expiring = await mint();
    now += REMOTE_PAIRING_CODE_TTL_MS;
    const late = await submitPair(expiring);
    expect(late.statusCode).toBe(303);
    expect(late.headers["location"]).toBe("/");
    expect(late.headers["set-cookie"]).toBeUndefined();
  });

  it("peekPairingCode 不消耗码且识别过期/用过/错码/被覆盖/清空；GET /auth/pair 无效码出失效说明页、有效码出确认页", async () => {
    let now = 1_700_000_000_000;
    const { context, localBearer, remoteDevices } = setupRemoteHttp({ now: () => now });

    // 未生成配对码时，空码和任意码都是 invalid
    expect(remoteDevices.peekPairingCode("")).toBe("invalid");
    expect(remoteDevices.peekPairingCode("nonexistent")).toBe("invalid");

    const mint = async () => {
      const res = await context.server.inject({
        method: "POST",
        url: "/api/v1/remote-access/pairing-codes",
        headers: { ...LOCAL_WRITE, ...localBearer },
      });
      expect(res.statusCode).toBe(200);
      return new URL(res.json<RemotePairingCodeResponse>().url).searchParams.get("code")!;
    };

    const assertInvalidPage = async (url: string, locale: "zh-CN" | "en") => {
      const res = await context.server.inject({
        method: "GET",
        url,
        headers: REMOTE_HOST,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/html");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("same-origin");
      expect(res.headers["content-security-policy"]).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      );
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(res.body).not.toContain("<form");
      expect(res.body).not.toContain("<script");
      if (locale === "zh-CN") {
        expect(res.body).toContain("配对码已失效");
        expect(res.body).toContain(
          "配对码 5 分钟内有效、只能用一次。请在 Mac 上的 SuDuo「设置 › 远程访问」里重新点「配对新设备」，再扫新的二维码。",
        );
      } else {
        expect(res.body).toContain("Pairing code expired");
        expect(res.body).toContain("Settings › Remote access");
        expect(res.body).toContain("Pair new device");
      }
    };

    // 1. 缺 code 参数或错码 → 失效页（中/英）
    await assertInvalidPage(REMOTE_PAIR_PATH, "zh-CN");
    await assertInvalidPage(`${REMOTE_PAIR_PATH}?code=wrong-code&locale=en`, "en");

    // 2. 有效码多次 peek 不消耗，错码 peek 也不影响有效码
    const code1 = await mint();
    expect(remoteDevices.peekPairingCode(code1)).toBe("valid");
    expect(remoteDevices.peekPairingCode("wrong-code")).toBe("invalid");
    expect(remoteDevices.peekPairingCode(code1)).toBe("valid");

    // GET 有效码返回确认页且不消耗
    const validGet = await context.server.inject({
      method: "GET",
      url: `${REMOTE_PAIR_PATH}?code=${encodeURIComponent(code1)}`,
      headers: REMOTE_HOST,
    });
    expect(validGet.statusCode).toBe(200);
    expect(validGet.body).toContain("配对这台设备");
    expect(validGet.body).toContain('<form method="post" action="/auth/pair">');
    expect(remoteDevices.peekPairingCode(code1)).toBe("valid");

    // 3. POST 消耗后：peek 返回 invalid，再次 GET 返回失效页
    const exchanged = await context.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: { ...REMOTE_WRITE, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ code: code1 }).toString(),
    });
    expect(exchanged.statusCode).toBe(303);
    expect(exchanged.headers["set-cookie"]).toBeDefined();
    expect(remoteDevices.peekPairingCode(code1)).toBe("invalid");
    await assertInvalidPage(`${REMOTE_PAIR_PATH}?code=${encodeURIComponent(code1)}`, "zh-CN");

    // 4. 生成新码覆盖旧码：旧码 invalid，新码 valid
    const oldCode = await mint();
    const newCode = await mint();
    expect(remoteDevices.peekPairingCode(oldCode)).toBe("invalid");
    expect(remoteDevices.peekPairingCode(newCode)).toBe("valid");
    await assertInvalidPage(`${REMOTE_PAIR_PATH}?code=${encodeURIComponent(oldCode)}`, "zh-CN");

    // 5. 5 分钟过期后：peek 返回 invalid，GET 返回失效页（中/英）
    now += REMOTE_PAIRING_CODE_TTL_MS;
    expect(remoteDevices.peekPairingCode(newCode)).toBe("invalid");
    await assertInvalidPage(`${REMOTE_PAIR_PATH}?code=${encodeURIComponent(newCode)}`, "zh-CN");
    await assertInvalidPage(`${REMOTE_PAIR_PATH}?code=${encodeURIComponent(newCode)}&locale=en`, "en");

    // 6. clearAll 后：未过期的码也变 invalid
    const clearedCode = await mint();
    expect(remoteDevices.peekPairingCode(clearedCode)).toBe("valid");
    remoteDevices.clearAll();
    expect(remoteDevices.peekPairingCode(clearedCode)).toBe("invalid");
  });

  it("请求日志里 /auth/pair 的 code= 被抹掉且 POST 表单与设备凭据均不进日志", async () => {
    const logLines: string[] = [];
    const { context, localBearer } = setupRemoteHttp({ logLines });
    const minted = await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...localBearer },
    });
    const code = new URL(minted.json<RemotePairingCodeResponse>().url).searchParams.get("code")!;
    await context.server.inject({
      method: "GET",
      url: `${REMOTE_PAIR_PATH}?code=${encodeURIComponent(code)}`,
      headers: REMOTE_HOST,
    });
    const paired = await context.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: { ...REMOTE_WRITE, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ code, name: "My iPad" }).toString(),
    });
    const cookie = String(paired.headers["set-cookie"]).split(";")[0]!;
    const token = cookie.slice(`${REMOTE_DEVICE_COOKIE}=`.length);
    await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } });
    const log = logLines.join("\n");
    expect(log).toContain(`${REMOTE_PAIR_PATH}?code=<redacted>`);
    expect(log).not.toContain(code);
    expect(log).not.toContain(token);
  });

  it("凭据只存 sha256（无明文）、文件权限 600、OWN_TEMP_FILE 清理暂存文件、重启可恢复、lastUsedAt 每分钟节流落盘", async () => {
    let now = 1_700_000_000_000;
    const { context, pairDevice, devicesFile, secretsDir } = setupRemoteHttp({ now: () => now });
    const { token, cookie } = await pairDevice();

    // 磁盘内容不含明文，只有 sha256；权限 600
    const rawText = readFileSync(devicesFile, "utf8");
    expect(rawText).not.toContain(token);
    const expectedHash = createHash("sha256").update(token, "utf8").digest("hex");
    expect(rawText).toContain(expectedHash);
    if (process.platform !== "win32") {
      expect(statSync(devicesFile).mode & 0o777).toBe(0o600);
      expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
    }

    // OWN_TEMP_FILE 能清理 remote-devices 暂存文件
    const staleTemp = join(secretsDir, "remote-devices.json.12345678-1234-1234-1234-123456789abc.tmp");
    writeFileSync(staleTemp, "partial");
    expect(existsSync(staleTemp)).toBe(true);
    removeStaleTempFiles(secretsDir);
    expect(existsSync(staleTemp)).toBe(false);

    // lastUsedAt 内存实时更新、落盘最多每分钟一次
    const t0Iso = new Date(now).toISOString();
    now += 15_000;
    const t15Iso = new Date(now).toISOString();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(200);
    const memList = (
      await context.server.inject({ method: "GET", url: "/api/v1/remote-access/devices", headers: { ...REMOTE_HOST, cookie } })
    ).json<RemoteDevicesResponse>();
    expect(memList.devices[0]!.lastUsedAt).toBe(t15Iso);
    // 15 秒内未落盘
    const diskBeforeMinute = JSON.parse(readFileSync(devicesFile, "utf8")) as { devices: Array<{ lastUsedAt: string }> };
    expect(diskBeforeMinute.devices[0]!.lastUsedAt).toBe(t0Iso);

    // 超过 60 秒后落盘
    now += 45_000;
    const t60Iso = new Date(now).toISOString();
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(200);
    const diskAfterMinute = JSON.parse(readFileSync(devicesFile, "utf8")) as { devices: Array<{ lastUsedAt: string }> };
    expect(diskAfterMinute.devices[0]!.lastUsedAt).toBe(t60Iso);

    // 重新从磁盘加载仍可校验同一凭据
    const reloaded = new RemoteDeviceService({ filePath: devicesFile, now: () => now });
    expect(reloaded.verify(token)).not.toBeNull();
    expect(reloaded.verify("wrong-token")).toBeNull();
  });

  it("Cookie 续期：24 小时内不重发，超过 24 小时重发同一 Cookie 并更新签发时间", async () => {
    let now = 1_700_000_000_000;
    const { context, pairDevice } = setupRemoteHttp({ now: () => now });
    const { cookie, setCookie } = await pairDevice();

    // 24 小时整（未超过）不重发
    now += REMOTE_DEVICE_COOKIE_RENEW_MS;
    const within = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } });
    expect(within.statusCode).toBe(200);
    expect(within.headers["set-cookie"]).toBeUndefined();

    // 超过 24 小时 → 重发同一个 Cookie
    now += 1;
    const renewed = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } });
    expect(renewed.statusCode).toBe(200);
    expect(renewed.headers["set-cookie"]).toBe(setCookie);

    // 紧接着下一次请求（24 小时内）不再重发
    now += 5_000;
    const afterRenew = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie } });
    expect(afterRenew.statusCode).toBe(200);
    expect(afterRenew.headers["set-cookie"]).toBeUndefined();
  });

  it("SSE 请求触发 Cookie 续期时响应头带 Set-Cookie；移除设备断开其 SSE 且不影响其它设备，clearAll 断开全部", async () => {
    let now = 1_700_000_000_000;
    const { context, pairDevice, remoteDevices } = setupRemoteHttp({ now: () => now });
    const devA = await pairDevice("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) Safari/604.1");
    const devB = await pairDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1");
    const baseUrl = await context.listen();
    const port = Number(new URL(baseUrl).port);

    const openRemoteSse = (cookie: string): Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      closed: Promise<void>;
      close(): void;
    }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/api/v1/codex/status",
            method: "GET",
            headers: {
              host: REMOTE_DOMAIN,
              cookie,
            },
          },
          (res) => {
            let resolveClosed!: () => void;
            const closed = new Promise<void>((r) => {
              resolveClosed = r;
            });
            res.once("close", resolveClosed);
            res.once("end", resolveClosed);
            res.once("error", resolveClosed);
            res.resume();
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              closed,
              close: () => req.destroy(),
            });
          },
        );
        req.once("error", reject);
        req.end();
      });

    // 1. 超过 24 小时后由 SSE 请求触发续期，writeHead 合并 raw.setHeader 带出 Set-Cookie
    now += REMOTE_DEVICE_COOKIE_RENEW_MS + 1;
    const sseA = await openRemoteSse(devA.cookie);
    expect(sseA.statusCode).toBe(200);
    expect(sseA.headers["content-type"]).toContain("text/event-stream");
    expect(sseA.headers["set-cookie"]).toEqual([devA.setCookie]);

    // 2. 同时打开设备 B 的 SSE（同样超期，顺便核对它也能开着）
    const sseB = await openRemoteSse(devB.cookie);
    expect(sseB.statusCode).toBe(200);

    // 3. 移除设备 A → A 的 SSE 立即断开，B 的 SSE 仍保持打开
    const list = remoteDevices.list(null).devices;
    const devAId = list.find((d) => d.name === "iPad · Safari")!.id;
    let bClosed = false;
    void sseB.closed.then(() => {
      bClosed = true;
    });
    expect(remoteDevices.remove(devAId, { kind: "local" })).toBe(true);
    await Promise.race([
      sseA.closed,
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("sseA did not close")), 2_000)),
    ]);
    await new Promise((r) => setTimeout(r, 80));
    expect(bClosed).toBe(false);

    // 4. clearAll() → 剩余所有设备的 SSE 全部断开
    const devC = await pairDevice("Mozilla/5.0 (Linux; Android 14) Chrome/128.0 Safari/537.36");
    const sseC = await openRemoteSse(devC.cookie);
    expect(sseC.statusCode).toBe(200);

    remoteDevices.clearAll();
    await Promise.race([
      Promise.all([sseB.closed, sseC.closed]),
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("clearAll did not close all SSE")), 2_000)),
    ]);
    sseA.close();
    sseB.close();
    sseC.close();
  });

  it("从 User-Agent 推导设备名，含 iPadOS 识别与多语言兜底", () => {
    expect(
      deviceNameFromUserAgent(
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("iPad · Safari");
    expect(
      deviceNameFromUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("iPad · Safari");
    expect(
      deviceNameFromUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/128.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("iPhone · Chrome");
    expect(
      deviceNameFromUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0",
      ),
    ).toBe("Windows · Edge");
    expect(
      deviceNameFromUserAgent(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("Android · Chrome");
    expect(
      deviceNameFromUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0"),
    ).toBe("Linux · Firefox");
    expect(
      deviceNameFromUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0 Safari/537.36"),
    ).toBe("Mac · Chrome");
    expect(deviceNameFromUserAgent("curl/8.0", "zh-CN")).toBe("未知设备");
    expect(deviceNameFromUserAgent(undefined, "en")).toBe("Unknown device");
  });
});

describe("配对路由、设备列表与远程操作记录", () => {
  it("remoteHost 为 null 时生成配对码回 400 REMOTE_ACCESS_NOT_CONNECTED；本机与远程均可列设备、生成配对码、删除设备", async () => {
    const { context, localBearer, setRemoteHost, pairDevice } = setupRemoteHttp({ initialRemoteHost: null });

    const disconnected = await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...localBearer },
    });
    expect(disconnected.statusCode).toBe(400);
    expect(disconnected.json()).toMatchObject({ error: { code: "REMOTE_ACCESS_NOT_CONNECTED" } });

    setRemoteHost(REMOTE_DOMAIN);
    const ipad = await pairDevice(
      "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    );
    const iphone = await pairDevice(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      { ...REMOTE_WRITE, cookie: ipad.cookie },
    );

    // 远程查询设备列表：current 标出发请求的设备
    const remoteList = (
      await context.server.inject({
        method: "GET",
        url: "/api/v1/remote-access/devices",
        headers: { ...REMOTE_HOST, cookie: iphone.cookie },
      })
    ).json<RemoteDevicesResponse>();
    expect(remoteList.devices).toHaveLength(2);
    const ipadView = remoteList.devices.find((d) => d.name === "iPad · Safari")!;
    const iphoneView = remoteList.devices.find((d) => d.name === "iPhone · Safari")!;
    expect(ipadView.pairedBy).toEqual({ kind: "local" });
    expect(ipadView.current).toBe(false);
    expect(iphoneView.pairedBy).toEqual({ kind: "device", deviceId: ipadView.id, name: "iPad · Safari" });
    expect(iphoneView.current).toBe(true);
    expect(remoteList.currentDeviceId).toBe(iphoneView.id);

    // 本机查询设备列表：currentDeviceId 为 null
    const localList = (
      await context.server.inject({
        method: "GET",
        url: "/api/v1/remote-access/devices",
        headers: { ...LOCAL_HOST, ...localBearer },
      })
    ).json<RemoteDevicesResponse>();
    expect(localList.currentDeviceId).toBeNull();
    expect(localList.devices.every((d) => d.current === false)).toBe(true);
  });

  it("操作记录：远程配对、移除、5 个管理路由成功才记；本机与失败不记；只留 50 条；subscribeActivity 收得到", async () => {
    const { context, localBearer, remoteDevices, pairDevice } = setupRemoteHttp({ registerAdminStubs: true });
    const received: RemoteAccessActivity[] = [];
    const unsubscribe = remoteDevices.subscribeActivity((entry) => received.push(entry));

    // 本机发起配对 → 不记
    const ipad = await pairDevice(
      "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    );
    expect(received).toHaveLength(0);

    // 远程发起配对并被兑换 → 记 pair_device（detail = 新设备名）
    const iphone = await pairDevice(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
      { ...REMOTE_WRITE, cookie: ipad.cookie },
    );
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      deviceName: "iPad · Safari",
      action: "pair_device",
      detail: "iPhone · Safari",
    });

    // 远程移除设备 → 记 remove_device
    const listBeforeRemove = remoteDevices.list(null);
    const iphoneId = listBeforeRemove.devices.find((d) => d.name === "iPhone · Safari")!.id;
    const delRes = await context.server.inject({
      method: "DELETE",
      url: `/api/v1/remote-access/devices/${iphoneId}`,
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie },
    });
    expect(delRes.statusCode).toBe(204);
    expect(received[1]).toMatchObject({
      deviceName: "iPad · Safari",
      action: "remove_device",
      detail: "iPhone · Safari",
    });
    // 被移除的设备立即失效
    expect((await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: { ...REMOTE_HOST, cookie: iphone.cookie } })).statusCode).toBe(401);

    // 本机调用管理路由 → 不记
    expect(
      (
        await context.server.inject({
          method: "PUT",
          url: "/api/v1/remote-access/enabled",
          headers: { ...LOCAL_WRITE, ...localBearer, "content-type": "application/json" },
          payload: { enabled: true },
        })
      ).statusCode,
    ).toBe(200);
    expect(received).toHaveLength(2);

    // 远程调用管理路由失败（400 / 500）→ 不记
    expect(
      (
        await context.server.inject({
          method: "PUT",
          url: "/api/v1/remote-access/enabled",
          headers: { ...REMOTE_WRITE, cookie: ipad.cookie, "content-type": "application/json" },
          payload: { enabled: true, fail: true },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await context.server.inject({
          method: "POST",
          url: "/api/v1/remote-access/cloudflare/login",
          headers: { ...REMOTE_WRITE, cookie: ipad.cookie, "content-type": "application/json" },
          payload: { fail: true },
        })
      ).statusCode,
    ).toBe(500);
    expect(received).toHaveLength(2);

    // 远程调用 5 个管理路由成功 → 逐条记录
    await context.server.inject({
      method: "PUT",
      url: "/api/v1/remote-access/enabled",
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie, "content-type": "application/json" },
      payload: { enabled: true },
    });
    await context.server.inject({
      method: "PUT",
      url: "/api/v1/remote-access/enabled",
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie, "content-type": "application/json" },
      payload: { enabled: false },
    });
    await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/cloudflare/login",
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie },
    });
    await context.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/tunnel",
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie, "content-type": "application/json" },
      payload: { hostname: "su.example.test" },
    });
    await context.server.inject({
      method: "DELETE",
      url: "/api/v1/remote-access/cloudflare",
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie },
    });
    await context.server.inject({
      method: "PUT",
      url: "/api/v1/remote-access/cloudflared",
      headers: { ...REMOTE_WRITE, cookie: ipad.cookie, "content-type": "application/json" },
      payload: { path: "/usr/local/bin/cloudflared" },
    });

    expect(received.slice(2).map((item) => [item.action, item.detail])).toEqual([
      ["enable", null],
      ["disable", null],
      ["login", null],
      ["create_tunnel", "su.example.test"],
      ["unbind", null],
      ["set_cloudflared_path", null],
    ]);

    // 取消订阅后不再收到通知
    unsubscribe();
    const countAfterUnsub = received.length;

    // 超过 50 条只保留最近 50 条
    for (let i = 0; i < 60; i += 1) {
      remoteDevices.recordActivity({ id: "d-1", name: "iPad · Safari" }, "enable", `step-${String(i)}`);
    }
    expect(received).toHaveLength(countAfterUnsub);
    const activity = remoteDevices.list(null).activity;
    expect(activity).toHaveLength(50);
    expect(activity[0]!.detail).toBe("step-59");
    expect(activity[49]!.detail).toBe("step-10");
  });
});

describe("createSuDuoApplication 接线", () => {
  it("默认 remoteHost 返回 null；注入 remoteHost 后端到端放行并落盘到 secrets/remote-devices.json", async () => {
    const root = createTempDir("suduo-remote-app-");
    const transport: CodexTransportFactory = {
      kind: "stdio",
      connect: async () => {
        throw new Error("Codex is not used in this test");
      },
    };
    let currentRemoteHost: string | null = REMOTE_DOMAIN;

    const appDefault = createSuDuoApplication({
      databasePath: join(root, "default", "suduo.sqlite"),
      dataDir: join(root, "default"),
      settingsFile: join(root, "default", "settings.json"),
      secretsFile: join(root, "default", "secrets", "access.json"),
      codexHome: join(root, "default", "codex-home"),
      codexBin: join(root, "no-such-codex"),
      runtimeTransport: transport,
      webRoot: root,
      prewarmAgents: false,
    });
    contexts.push(appDefault);

    // 默认 remoteHost 为 null → 拒绝隧道域名，且本机生成配对码报 REMOTE_ACCESS_NOT_CONNECTED
    expect((await appDefault.server.inject({ method: "GET", url: "/healthz", headers: REMOTE_HOST })).statusCode).toBe(403);
    const notConnected = await appDefault.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...appDefault.localAuthHeader() },
    });
    expect(notConnected.statusCode).toBe(400);
    expect(notConnected.json()).toMatchObject({ error: { code: "REMOTE_ACCESS_NOT_CONNECTED" } });

    // 注入 remoteHost 后端到端配对与访问
    const app = createSuDuoApplication({
      databasePath: join(root, "enabled", "suduo.sqlite"),
      dataDir: join(root, "enabled"),
      settingsFile: join(root, "enabled", "settings.json"),
      secretsFile: join(root, "enabled", "secrets", "access.json"),
      codexHome: join(root, "enabled", "codex-home"),
      codexBin: join(root, "no-such-codex"),
      runtimeTransport: transport,
      webRoot: root,
      prewarmAgents: false,
      remoteHost: () => currentRemoteHost,
    });
    contexts.push(app);

    const minted = await app.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...app.localAuthHeader() },
    });
    expect(minted.statusCode).toBe(200);
    const pairUrl = new URL(minted.json<RemotePairingCodeResponse>().url);
    expect(pairUrl.origin).toBe(`https://${REMOTE_DOMAIN}`);

    const paired = await app.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/128.0 Safari/537.36",
      },
      payload: new URLSearchParams({ code: pairUrl.searchParams.get("code")! }).toString(),
    });
    expect(paired.statusCode).toBe(303);
    const cookie = String(paired.headers["set-cookie"]).split(";")[0]!;

    // 远程带设备 Cookie 可调 /api/v1/settings，不带或带本机口令被拒
    expect((await app.server.inject({ method: "GET", url: "/api/v1/settings", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(200);
    expect((await app.server.inject({ method: "GET", url: "/api/v1/settings", headers: { ...REMOTE_HOST, ...app.localAuthHeader() } })).statusCode).toBe(401);

    // 文件落盘在 secrets/remote-devices.json
    const storedPath = join(root, "enabled", "secrets", REMOTE_DEVICES_FILE);
    expect(existsSync(storedPath)).toBe(true);

    // 隧道断开（remoteHost 返回 null）后立即 403
    currentRemoteHost = null;
    expect((await app.server.inject({ method: "GET", url: "/api/v1/settings", headers: { ...REMOTE_HOST, cookie } })).statusCode).toBe(403);
  });
});
