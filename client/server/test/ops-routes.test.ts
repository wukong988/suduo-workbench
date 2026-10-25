import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime, OpsRevealResponseDto, OpsTestConnectionResultDto, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * 运维账号的本机接口（团队运维账号，技术设计第七节）：查看密码、测试连接带 `Cache-Control: no-store`、要本机口令；
 * 账号与分配的转发原样交回、变动后丢缓存；转发的请求体（含密码）不进日志。
 */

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

const KEY = "ops-local-key-0123456789";
const HOST = { host: "127.0.0.1:8787" };
const SAME_ORIGIN = { ...HOST, origin: "http://127.0.0.1:8787" };
const BEARER = { authorization: `Bearer ${KEY}` };
const PASSWORD = "Reveal-Me-Passw0rd#1";
const contexts: Array<ReturnType<typeof createMinimalHttpContext>> = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

function setup() {
  const revealed: OpsRevealResponseDto = {
    accountId: "a0000000-0000-4000-8000-000000000001",
    kind: "mysql",
    name: "订单库-只读",
    environment: "prod",
    secret: { password: PASSWORD },
    secretVersion: 2,
    usageId: "u-1",
    displaySeconds: 30,
  };
  const tested: OpsTestConnectionResultDto = {
    outcome: "connected",
    hostKeyFingerprint: null,
    fingerprintMatches: null,
    tlsFingerprint: `SHA256:${"A".repeat(43)}`,
    tlsFingerprintMatches: null,
    serverVersion: "8.4.13",
    errorKind: null,
    message: "ok",
    durationMs: 3,
    secretSource: "form",
  };
  const tools = {
    reveal: vi.fn(async () => revealed),
    test: vi.fn(async () => tested),
    dropCache: vi.fn(),
  };
  const remote = { forward: vi.fn(async (input: { method: string; path: string; body?: unknown }) => ({ status: input.method === "DELETE" ? 204 : 200, body: input.method === "DELETE" ? null : { ok: true, path: input.path } })) };
  const logLines: string[] = [];
  const context = createMinimalHttpContext(new IdleRuntime(), {
    localAuth: new LocalAuth({ key: KEY }),
    ops: { remote, tools },
    logger: { level: "info", stream: { write: (line: string) => logLines.push(line) } },
  });
  contexts.push(context);
  return { context, tools, remote, logLines };
}

describe("运维账号的本机接口", () => {
  it("查看密码：要本机口令；现取、带 no-store", async () => {
    const { context, tools } = setup();
    const denied = await context.server.inject({ method: "POST", url: "/api/v2/ops-accounts/a0000000-0000-4000-8000-000000000001/reveal", headers: SAME_ORIGIN });
    expect(denied.statusCode).toBe(401);
    expect(tools.reveal).not.toHaveBeenCalled();
    const ok = await context.server.inject({ method: "POST", url: "/api/v2/ops-accounts/a0000000-0000-4000-8000-000000000001/reveal", headers: { ...SAME_ORIGIN, ...BEARER } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json<OpsRevealResponseDto>()).toMatchObject({ secret: { password: PASSWORD }, displaySeconds: 30 });
    expect(tools.reveal).toHaveBeenCalledWith("a0000000-0000-4000-8000-000000000001");
  });

  it("测试连接：要本机口令；参数只认这几项；带 no-store，回证书指纹", async () => {
    const { context, tools } = setup();
    expect((await context.server.inject({ method: "POST", url: "/api/v2/ops-accounts/test", headers: { ...SAME_ORIGIN, "content-type": "application/json" }, payload: { accountId: "x" } })).statusCode).toBe(401);
    const bad = await context.server.inject({ method: "POST", url: "/api/v2/ops-accounts/test", headers: { ...SAME_ORIGIN, ...BEARER, "content-type": "application/json" }, payload: { kind: "redis" } });
    expect(bad.statusCode).toBe(400);
    const ok = await context.server.inject({
      method: "POST",
      url: "/api/v2/ops-accounts/test",
      headers: { ...SAME_ORIGIN, ...BEARER, "content-type": "application/json" },
      payload: { kind: "mysql", connection: { host: "h", port: 3306, username: "u", tls: "off" }, secret: { password: PASSWORD }, extra: "ignored" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json<OpsTestConnectionResultDto>()).toMatchObject({ outcome: "connected", tlsFingerprint: `SHA256:${"A".repeat(43)}` });
    expect(tools.test).toHaveBeenCalledWith({ kind: "mysql", connection: { host: "h", port: 3306, username: "u", tls: "off" }, secret: { password: PASSWORD } }, "zh-CN");
  });

  it("账号、分配一比一转发到云端，变动之后丢掉会话工具的账号缓存；请求体里的密码不进日志", async () => {
    const { context, tools, remote, logLines } = setup();
    const created = await context.server.inject({
      method: "POST",
      url: "/api/v2/projects/p-1/ops-accounts",
      headers: { ...SAME_ORIGIN, ...BEARER, "content-type": "application/json" },
      payload: { kind: "mysql", name: "库", environment: "dev", connection: { host: "h", port: 3306, username: "u", tls: "off" }, secret: { password: PASSWORD } },
    });
    expect(created.statusCode).toBe(200);
    expect(created.headers["cache-control"]).toBe("no-store");
    expect(remote.forward).toHaveBeenCalledWith(expect.objectContaining({ method: "POST", path: "/v2/projects/p-1/ops-accounts", body: expect.objectContaining({ secret: { password: PASSWORD } }) }));
    expect(tools.dropCache).toHaveBeenCalledTimes(1);
    const removed = await context.server.inject({ method: "DELETE", url: "/api/v2/ops-accounts/a-1", headers: { ...SAME_ORIGIN, ...BEARER } });
    expect(removed.statusCode).toBe(204);
    expect(tools.dropCache).toHaveBeenCalledTimes(2);
    const listed = await context.server.inject({ method: "GET", url: "/api/v2/projects/p-1/ops-usage?limit=10&accountId=a-1", headers: { ...HOST, ...BEARER } });
    expect(listed.statusCode).toBe(200);
    expect(remote.forward).toHaveBeenLastCalledWith(expect.objectContaining({ method: "GET", path: "/v2/projects/p-1/ops-usage", query: { limit: "10", accountId: "a-1" } }));
    expect(tools.dropCache).toHaveBeenCalledTimes(2);
    expect(logLines.join("\n")).not.toContain(PASSWORD);
  });
});
