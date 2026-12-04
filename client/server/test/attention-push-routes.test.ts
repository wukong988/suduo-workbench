import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  AttentionResponse,
  PushNotificationPayload,
  PushSubscriptionResponse,
  PushTestResponse,
  PushVapidPublicKeyResponse,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import { LOCALE_HEADER, REMOTE_DEVICE_COOKIE, REMOTE_PAIR_PATH } from "@suduo/client-contracts";
import { AttentionService } from "../src/application/attention/attention-service.js";
import { EventBroker } from "../src/application/event-broker.js";
import { PUSH_STORE_FILE, PushService } from "../src/application/push/push-service.js";
import { decryptAes128Gcm } from "../src/application/push/web-push.js";
import { REMOTE_DEVICES_FILE, RemoteDeviceService } from "../src/application/remote-access/remote-devices.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import { LoopbackGuard } from "../src/infrastructure/http/loopback-guard.js";
import { ProxyFetchClient } from "../src/infrastructure/http/proxy-fetch.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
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

function generateSubscriberKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: auth.toString("base64url"),
    authBytes: auth,
  };
}

describe("attention 与 push HTTP 接口", () => {
  it("GET /api/v1/attention 本机与远程设备都可用，push 接口只认远程配对设备且 push.json 权限为 600", async () => {
    const secretsDir = mkdtempSync(join(tmpdir(), "suduo-push-routes-"));
    cleanups.push(() => rmSync(secretsDir, { recursive: true, force: true }));

    // 启动本机假推送服务
    const receivedBodies: Buffer[] = [];
    const fakePush: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks));
        res.writeHead(201);
        res.end();
      });
    });
    await new Promise<void>((resolve) => fakePush.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          fakePush.closeAllConnections();
          fakePush.close(() => resolve());
        }),
    );
    const fakePushBase = `http://127.0.0.1:${String((fakePush.address() as AddressInfo).port)}`;

    const remoteHost = () => REMOTE_DOMAIN;
    const remoteDevices = new RemoteDeviceService({ filePath: join(secretsDir, REMOTE_DEVICES_FILE) });
    const localAuth = new LocalAuth({ key: "local-secret-key-0123456789" });
    const proxyClient = new ProxyFetchClient(() => ({
      httpProxy: "",
      httpsProxy: "",
      allProxy: "",
      noProxy: "127.0.0.1,localhost",
    }));
    cleanups.push(() => proxyClient.close());

    const database = openBetterSqlite3Database(":memory:");
    runMigrations(database);
    cleanups.push(() => database.close());
    const projects = new ProjectRepository(database);
    const sessions = new SessionRepository(database);
    const events = new EventRepository(database);
    const approvals = new ApprovalRepository(database);
    const broker = new EventBroker();

    const pushFile = join(secretsDir, PUSH_STORE_FILE);
    const attention = new AttentionService({
      broker,
      sessions,
      projects,
      approvals,
      events,
    });
    cleanups.push(() => attention.dispose());

    const push = new PushService({
    allowLoopbackHttpEndpoint: true,
      filePath: pushFile,
      fetch: proxyClient.fetch,
      attention,
      broker,
      remoteDevices,
      sessions,
    });
    cleanups.push(() => push.dispose());

    const httpCtx = createMinimalHttpContext(new IdleRuntime(), {
      requestGuard: new LoopbackGuard({ remoteHost }),
      localAuth,
      remoteDevices,
      remoteHost,
      attention,
      push,
    });
    cleanups.push(() => httpCtx.close());

    const localBearer = { authorization: "Bearer local-secret-key-0123456789" };

    // 配对一台远程设备
    const minted = await httpCtx.server.inject({
      method: "POST",
      url: "/api/v1/remote-access/pairing-codes",
      headers: { ...LOCAL_WRITE, ...localBearer },
    });
    expect(minted.statusCode).toBe(200);
    const pairUrl = new URL((minted.json() as { url: string }).url);
    const code = pairUrl.searchParams.get("code")!;

    const paired = await httpCtx.server.inject({
      method: "POST",
      url: REMOTE_PAIR_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1",
      },
      payload: `code=${encodeURIComponent(code)}`,
    });
    expect(paired.statusCode).toBe(303);
    const setCookie = String(paired.headers["set-cookie"]);
    const token = new RegExp(`${REMOTE_DEVICE_COOKIE}=([^;]+)`).exec(setCookie)![1]!;
    const remoteCookie = { cookie: `${REMOTE_DEVICE_COOKIE}=${token}` };

    // 制造一条待审批项
    const project = projects.create({ id: "p-1", name: "SuDuo", rootPath: secretsDir, rootPathKey: secretsDir });
    const session = sessions.create({
      id: "s-1",
      projectId: project.id,
      title: "修复接口",
      state: "active",
      approvalMode: "ask",
    });
    broker.publish({
      schemaVersion: 1,
      seq: 1,
      eventId: "e-1",
      sessionId: session.id,
      source: "test",
      type: "approval.requested",
      payload: { approvalId: "ap-1", kind: "command", display: { command: "pnpm lint" } },
      threadRef: null,
      turnRef: null,
      ts: Date.now(),
    });

    // 1. GET /api/v1/attention 本机和远程都能调
    const localAttention = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v1/attention",
      headers: { ...LOCAL_HOST, ...localBearer },
    });
    expect(localAttention.statusCode).toBe(200);
    expect((localAttention.json() as AttentionResponse).count).toBe(1);

    const remoteAttention = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v1/attention",
      headers: { ...REMOTE_HOST, ...remoteCookie, [LOCALE_HEADER]: "en" },
    });
    expect(remoteAttention.statusCode).toBe(200);
    const remoteBody = remoteAttention.json() as AttentionResponse;
    expect(remoteBody.count).toBe(1);
    expect(remoteBody.items[0]?.title).toContain("wants to run a command");

    // 2. 本机调用所有 4 个 push 接口一律回 400（文案说明「推送只给配对的远程设备」）
    const keys = generateSubscriberKeys();
    const localPushCalls = [
      { method: "GET" as const, url: "/api/v1/push/vapid-public-key", headers: { ...LOCAL_HOST, ...localBearer, [LOCALE_HEADER]: "zh-CN" } },
      {
        method: "PUT" as const,
        url: "/api/v1/push/subscription",
        headers: { ...LOCAL_WRITE, ...localBearer, [LOCALE_HEADER]: "zh-CN" },
        payload: { endpoint: `${fakePushBase}/sub/local`, keys: { p256dh: keys.p256dh, auth: keys.auth } },
      },
      { method: "DELETE" as const, url: "/api/v1/push/subscription", headers: { ...LOCAL_WRITE, ...localBearer, [LOCALE_HEADER]: "zh-CN" } },
      { method: "POST" as const, url: "/api/v1/push/test", headers: { ...LOCAL_WRITE, ...localBearer, [LOCALE_HEADER]: "zh-CN" } },
    ];
    for (const call of localPushCalls) {
      const res = await httpCtx.server.inject(call);
      expect(res.statusCode).toBe(400);
      const err = res.json() as { error: { code: string; message: string } };
      expect(err.error.code).toBe("PUSH_REMOTE_DEVICE_ONLY");
      expect(err.error.message).toContain("推送只给配对的远程设备");
    }

    // 3. 远程设备调用 4 个 push 接口全部可用
    const keyRes = await httpCtx.server.inject({
      method: "GET",
      url: "/api/v1/push/vapid-public-key",
      headers: { ...REMOTE_HOST, ...remoteCookie },
    });
    expect(keyRes.statusCode).toBe(200);
    expect((keyRes.json() as PushVapidPublicKeyResponse).publicKey.length).toBeGreaterThan(80);

    const subRes = await httpCtx.server.inject({
      method: "PUT",
      url: "/api/v1/push/subscription",
      headers: { ...REMOTE_WRITE, ...remoteCookie },
      payload: {
        endpoint: `${fakePushBase}/sub/iphone`,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        prefs: { events: { session_completed: true }, hideContent: false },
      },
    });
    expect(subRes.statusCode).toBe(200);
    const subBody = subRes.json() as PushSubscriptionResponse;
    expect(subBody.endpoint).toBe(`${fakePushBase}/sub/iphone`);
    expect(subBody.prefs.events.session_completed).toBe(true);
    expect(subBody.prefs.events.approval).toBe(true);

    // secrets/push.json 文件权限必须是 600
    if (process.platform !== "win32") {
      expect(statSync(pushFile).mode & 0o777).toBe(0o600);
    }

    // 发测试推送并解密校验
    const testRes = await httpCtx.server.inject({
      method: "POST",
      url: "/api/v1/push/test",
      headers: { ...REMOTE_WRITE, ...remoteCookie },
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json() as PushTestResponse).toEqual({ ok: true, statusCode: 201 });
    expect(receivedBodies).toHaveLength(1);
    const decrypted = JSON.parse(
      decryptAes128Gcm({ body: receivedBodies[0]!, uaPrivateKey: keys.privateKey, authSecret: keys.authBytes }).toString("utf8"),
    ) as PushNotificationPayload;
    expect(decrypted.title).toBe("SuDuo 测试推送");
    expect(decrypted.badge).toBe(1);

    // 取消订阅后再发测试推送回 404
    const delRes = await httpCtx.server.inject({
      method: "DELETE",
      url: "/api/v1/push/subscription",
      headers: { ...REMOTE_WRITE, ...remoteCookie },
    });
    expect(delRes.statusCode).toBe(204);

    const afterDelTest = await httpCtx.server.inject({
      method: "POST",
      url: "/api/v1/push/test",
      headers: { ...REMOTE_WRITE, ...remoteCookie },
    });
    expect(afterDelTest.statusCode).toBe(404);
  });
});
