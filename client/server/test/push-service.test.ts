import { createECDH, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EventEnvelope, JsonValue, PushNotificationPayload } from "@suduo/client-contracts";
import { AttentionService } from "../src/application/attention/attention-service.js";
import { EventBroker } from "../src/application/event-broker.js";
import { PUSH_STORE_FILE, PushService } from "../src/application/push/push-service.js";
import { decryptAes128Gcm, verifyVapidJwt } from "../src/application/push/web-push.js";
import { REMOTE_DEVICES_FILE, RemoteDeviceService } from "../src/application/remote-access/remote-devices.js";
import { removeStaleTempFiles } from "../src/application/secrets/local-secret-store.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { DelegationRepository } from "../src/infrastructure/db/repositories/delegation-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { ReviewRepository } from "../src/infrastructure/db/repositories/review-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { ProxyFetchClient } from "../src/infrastructure/http/proxy-fetch.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

interface ReceivedPush {
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

async function startFakePushServer() {
  const received: ReceivedPush[] = [];
  let nextStatus = 201;
  let statusHandler: ((req: ReceivedPush) => number) | null = null;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: ReceivedPush = {
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      received.push(entry);
      const status = statusHandler !== null ? statusHandler(entry) : nextStatus;
      res.writeHead(status);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    received,
    setStatus(status: number) {
      nextStatus = status;
      statusHandler = null;
    },
    setStatusHandler(fn: (req: ReceivedPush) => number) {
      statusHandler = fn;
    },
  };
}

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

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("waitFor timed out");
}

function createPushHarness(options: { approvalCoalesceMs?: number; dispatchDelayMs?: number; allowLoopbackHttp?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "suduo-push-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const delegations = new DelegationRepository(database);
  const reviews = new ReviewRepository(database);
  const broker = new EventBroker();

  const project = projects.create({ id: "proj-1", name: "SuDuo", rootPath: dir, rootPathKey: dir });
  const session = sessions.create({
    id: "sess-1",
    projectId: project.id,
    title: "订单导出",
    state: "active",
    approvalMode: "ask",
    agentId: "codex",
  });
  const session2 = sessions.create({
    id: "sess-2",
    projectId: project.id,
    title: "登录优化",
    state: "active",
    approvalMode: "ask",
    agentId: "claude-code",
  });

  const remoteDevices = new RemoteDeviceService({ filePath: join(dir, REMOTE_DEVICES_FILE) });
  const proxyClient = new ProxyFetchClient(() => ({
    httpProxy: "",
    httpsProxy: "",
    allProxy: "",
    noProxy: "127.0.0.1,localhost",
  }));
  cleanups.push(() => proxyClient.close());

  const attention = new AttentionService({
    broker,
    sessions,
    projects,
    approvals,
    events,
    delegations,
    reviews,
    agentName: (id) => (id === "codex" ? "Codex" : "Claude Code"),
  });
  cleanups.push(() => attention.dispose());

  const pushFile = join(dir, PUSH_STORE_FILE);
  const push = new PushService({
    allowLoopbackHttpEndpoint: options.allowLoopbackHttp ?? true,
    filePath: pushFile,
    fetch: proxyClient.fetch,
    attention,
    broker,
    remoteDevices,
    sessions,
    approvalCoalesceMs: options.approvalCoalesceMs ?? 40,
    dispatchDelayMs: options.dispatchDelayMs ?? 15,
    log: () => undefined,
  });
  cleanups.push(() => push.dispose());

  let seq = 0;
  function publish(sessionId: string, type: string, payload: JsonValue): void {
    seq += 1;
    const envelope: EventEnvelope<string, JsonValue> = {
      schemaVersion: 1,
      seq,
      eventId: `ev-${String(seq)}`,
      sessionId,
      source: "test",
      type,
      payload,
      threadRef: null,
      turnRef: { threadId: "t-1", turnId: `turn-${String(seq)}` },
      ts: Date.now(),
    };
    broker.publish(envelope);
  }

  return { dir, pushFile, session, session2, remoteDevices, attention, push, broker, proxyClient, sessions, publish };
}

describe("PushService", () => {
  it("正式环境只认 https 域名端点，拒绝非 https、带认证信息、IP 字面量与 localhost", () => {
    const h = createPushHarness({ allowLoopbackHttp: false });
    const keys = generateSubscriberKeys();
    for (const endpoint of [
      "http://127.0.0.1:8787/x",
      "http://localhost/x",
      "http://example.com/x",
      "ftp://example.com/x",
      "https://user:pass@web.push.apple.com/abc",
      "https://user@web.push.apple.com/abc",
      "https://127.0.0.1/abc",
      "https://192.168.1.1/abc",
      "https://8.8.8.8/abc",
      "https://[::1]/abc",
      "https://[2001:db8::1]/abc",
      "https://localhost/abc",
      "https://foo.localhost/abc",
    ]) {
      expect(() => h.push.upsertSubscription("dev-1", { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } })).toThrow();
    }
    expect(() =>
      h.push.upsertSubscription("dev-1", { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: keys.p256dh, auth: keys.auth } }),
    ).not.toThrow();

    // 即使开启测试用 allowLoopbackHttp，带用户名/密码的端点仍然拒绝
    const hLoopback = createPushHarness({ allowLoopbackHttp: true });
    expect(() =>
      hLoopback.push.upsertSubscription("dev-1", {
        endpoint: "http://user:pass@127.0.0.1:8787/x",
        keys: { p256dh: keys.p256dh, auth: keys.auth },
      }),
    ).toThrow();
  });

  it("向假推送服务发送合法 VAPID 头与可解密的 aes128gcm 密文，且 push.json 权限为 600", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness();
    const keys = generateSubscriberKeys();

    const publicKey = h.push.vapidPublicKey();
    h.push.upsertSubscription("dev-1", {
      endpoint: `${fake.baseUrl}/sub/dev-1`,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });

    // 检查 secrets/push.json 权限为 600 且残留临时文件会被清理
    expect(existsSync(h.pushFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(h.pushFile).mode & 0o777).toBe(0o600);
    }
    const staleTmp = join(h.dir, "push.json.00000000-0000-0000-0000-000000000000.tmp");
    writeFileSync(staleTmp, "{}");
    removeStaleTempFiles(h.dir);
    expect(existsSync(staleTmp)).toBe(false);

    h.publish(h.session.id, "approval.requested", {
      approvalId: "a-1",
      kind: "command",
      display: { command: "pnpm test" },
    });

    await waitFor(() => fake.received.length === 1);
    const req = fake.received[0]!;
    expect(req.headers["content-encoding"]).toBe("aes128gcm");
    expect(req.headers["ttl"]).toBe("3600");
    expect(req.headers["urgency"]).toBe("high");

    const authHeader = String(req.headers["authorization"] ?? "");
    const match = /^vapid t=([^,]+), k=(.+)$/u.exec(authHeader);
    expect(match).not.toBeNull();
    expect(match![2]).toBe(publicKey);
    const verified = verifyVapidJwt(match![1]!, publicKey);
    expect(verified?.payload["aud"]).toBe(fake.baseUrl);

    const plaintext = decryptAes128Gcm({
      body: req.body,
      uaPrivateKey: keys.privateKey,
      authSecret: keys.authBytes,
    });
    const payload = JSON.parse(plaintext.toString("utf8")) as PushNotificationPayload;
    expect(payload).toMatchObject({
      title: "Codex 想运行命令",
      url: `/sessions/${h.session.id}`,
      tag: h.session.id,
      badge: 1,
    });
    expect(payload.body).toContain("pnpm test");
  });

  it("同会话短时间多个待批准合并为一条，且同一事件不重复推送", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness({ approvalCoalesceMs: 60 });
    const keys = generateSubscriberKeys();

    h.push.upsertSubscription("dev-1", {
      endpoint: `${fake.baseUrl}/sub/dev-1`,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });

    h.publish(h.session.id, "approval.requested", { approvalId: "a-1", kind: "command", display: { command: "cmd1" } });
    h.publish(h.session.id, "approval.requested", { approvalId: "a-2", kind: "command", display: { command: "cmd2" } });
    h.publish(h.session.id, "approval.requested", { approvalId: "a-3", kind: "command", display: { command: "cmd3" } });
    // 重复同一 approvalId 不重复入队
    h.publish(h.session.id, "approval.requested", { approvalId: "a-1", kind: "command", display: { command: "cmd1" } });

    await waitFor(() => fake.received.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fake.received).toHaveLength(1);

    const payload = JSON.parse(
      decryptAes128Gcm({ body: fake.received[0]!.body, uaPrivateKey: keys.privateKey, authSecret: keys.authBytes }).toString("utf8"),
    ) as PushNotificationPayload;
    expect(payload.title).toBe("有 3 个待批准");
    expect(payload.tag).toBe(h.session.id);
    expect(payload.badge).toBe(3);
  });

  it("发送前已消失的项不再推送（待批准与非审批项均生效）", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness({ approvalCoalesceMs: 60, dispatchDelayMs: 50 });
    const keys = generateSubscriberKeys();

    h.push.upsertSubscription("dev-1", {
      endpoint: `${fake.baseUrl}/sub/dev-1`,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });

    // 审批在合并窗口内被解决 -> 不发
    h.publish(h.session.id, "approval.requested", { approvalId: "a-gone", kind: "command", display: { command: "echo hi" } });
    h.publish(h.session.id, "approval.resolved", { approvalId: "a-gone", decision: "accept" });

    // 失败回合在发送前就开始了新回合 -> 不发
    h.publish(h.session.id, "turn.start-failed", { error: { message: "boom" } });
    h.publish(h.session.id, "turn.started", {});

    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(fake.received).toHaveLength(0);
  });

  it("按设备事件开关过滤、支持 hideContent 且 session_completed 默认关闭", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness({ approvalCoalesceMs: 30, dispatchDelayMs: 10 });
    const keys1 = generateSubscriberKeys();
    const keys2 = generateSubscriberKeys();

    // 设备 1：默认偏好（session_completed=false），开启 hideContent
    h.push.upsertSubscription("dev-1", {
      endpoint: `${fake.baseUrl}/sub/dev-1`,
      keys: { p256dh: keys1.p256dh, auth: keys1.auth },
      prefs: { hideContent: true },
    });
    // 设备 2：关闭 failed_turn，开启 session_completed
    h.push.upsertSubscription("dev-2", {
      endpoint: `${fake.baseUrl}/sub/dev-2`,
      keys: { p256dh: keys2.p256dh, auth: keys2.auth },
      prefs: { events: { failed_turn: false, session_completed: true } },
    });

    // 1. 回合失败：只推给设备 1，且隐藏正文
    h.publish(h.session.id, "turn.completed", { turn: { status: "failed", error: { message: "secret error" } } });
    await waitFor(() => fake.received.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0]!.url).toBe("/sub/dev-1");
    const dev1Payload = JSON.parse(
      decryptAes128Gcm({ body: fake.received[0]!.body, uaPrivateKey: keys1.privateKey, authSecret: keys1.authBytes }).toString("utf8"),
    ) as PushNotificationPayload;
    expect(dev1Payload.title).toBe("SuDuo");
    expect(dev1Payload.body).toBe("有 1 件事需要你");
    expect(dev1Payload.tag).toBe("suduo");
    expect(dev1Payload.url).toBe("/attention");

    // 2. 会话正常结束：不进「需要我」列表；默认不推给设备 1，只推给开启了开关的设备 2
    h.publish(h.session2.id, "turn.completed", { turn: { status: "completed" } });
    await waitFor(() => fake.received.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fake.received).toHaveLength(2);
    expect(fake.received[1]!.url).toBe("/sub/dev-2");
    expect(h.attention.list().items.some((item) => item.sessionId === h.session2.id)).toBe(false);
    const dev2Payload = JSON.parse(
      decryptAes128Gcm({ body: fake.received[1]!.body, uaPrivateKey: keys2.privateKey, authSecret: keys2.authBytes }).toString("utf8"),
    ) as PushNotificationPayload;
    expect(dev2Payload.title).toBe("会话完成");
    expect(dev2Payload.body).toBe("登录优化");
  });

  it("推送服务返回 404 或 410 时立即删除订阅", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness();
    const keys1 = generateSubscriberKeys();
    const keys2 = generateSubscriberKeys();

    h.push.upsertSubscription("dev-404", {
      endpoint: `${fake.baseUrl}/sub/404`,
      keys: { p256dh: keys1.p256dh, auth: keys1.auth },
    });
    h.push.upsertSubscription("dev-410", {
      endpoint: `${fake.baseUrl}/sub/410`,
      keys: { p256dh: keys2.p256dh, auth: keys2.auth },
    });

    fake.setStatusHandler((req) => (req.url === "/sub/404" ? 404 : 410));

    await expect(h.push.sendTest("dev-404")).rejects.toThrow();
    expect(h.push.getSubscription("dev-404")).toBeNull();
    expect(h.push.getSubscription("dev-410")).not.toBeNull();

    await expect(h.push.sendTest("dev-410")).rejects.toThrow();
    expect(h.push.getSubscription("dev-410")).toBeNull();
    expect(h.push.subscriptionCount()).toBe(0);
  });

  it("非 404/410 的失败（429、5xx、网络错误）只累加 failureCount 并记 lastError，不再自动删订阅", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness();
    const keys = generateSubscriberKeys();

    h.push.upsertSubscription("dev-flaky", {
      endpoint: `${fake.baseUrl}/sub/flaky`,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });

    // 连续 12 次 500 / 503 / 429 都不删订阅
    const statuses = [500, 500, 503, 429, 500, 503, 502, 429, 500, 503, 500, 429];
    for (const status of statuses) {
      fake.setStatus(status);
      await expect(h.push.sendTest("dev-flaky")).rejects.toThrow();
      expect(h.push.getSubscription("dev-flaky")).not.toBeNull();
    }
    const storedAfterHttp = JSON.parse(readFileSync(h.pushFile, "utf8")) as {
      subscriptions: Array<{ deviceId: string; failureCount: number; lastError: string | null }>;
    };
    expect(storedAfterHttp.subscriptions[0]).toMatchObject({
      deviceId: "dev-flaky",
      failureCount: statuses.length,
      lastError: "HTTP 429",
    });

    // 成功后清零 failureCount 与 lastError
    fake.setStatus(201);
    await expect(h.push.sendTest("dev-flaky")).resolves.toMatchObject({ ok: true, statusCode: 201 });
    const storedAfterSuccess = JSON.parse(readFileSync(h.pushFile, "utf8")) as {
      subscriptions: Array<{ deviceId: string; failureCount: number; lastError: string | null }>;
    };
    expect(storedAfterSuccess.subscriptions[0]).toMatchObject({
      deviceId: "dev-flaky",
      failureCount: 0,
      lastError: null,
    });

    // 网络错误也不删订阅，累加 failureCount 并记 lastError
    const failingPush = new PushService({
      allowLoopbackHttpEndpoint: true,
      filePath: join(h.dir, "push-net-err.json"),
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
      attention: h.attention,
      broker: h.broker,
      remoteDevices: h.remoteDevices,
      sessions: h.sessions,
      log: () => undefined,
    });
    cleanups.push(() => failingPush.dispose());
    failingPush.upsertSubscription("dev-net", {
      endpoint: `${fake.baseUrl}/sub/net`,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    });
    for (let i = 0; i < 12; i += 1) {
      await expect(failingPush.sendTest("dev-net")).rejects.toThrow();
      expect(failingPush.getSubscription("dev-net")).not.toBeNull();
    }
    const storedAfterNet = JSON.parse(readFileSync(join(h.dir, "push-net-err.json"), "utf8")) as {
      subscriptions: Array<{ deviceId: string; failureCount: number; lastError: string | null }>;
    };
    expect(storedAfterNet.subscriptions[0]).toMatchObject({
      deviceId: "dev-net",
      failureCount: 12,
      lastError: "ECONNREFUSED",
    });
  });

  it("启动加载 push.json 时自动清理已不存在设备的孤儿订阅并落盘", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness();
    const keys1 = generateSubscriberKeys();
    const keys2 = generateSubscriberKeys();

    const code1 = h.remoteDevices.mintPairingCode({ kind: "local" }).code;
    const paired1 = h.remoteDevices.exchange(code1, "iPhone Safari")!;
    const code2 = h.remoteDevices.mintPairingCode({ kind: "local" }).code;
    const paired2 = h.remoteDevices.exchange(code2, "iPad Safari")!;

    h.push.upsertSubscription(paired1.device.id, {
      endpoint: `${fake.baseUrl}/sub/alive`,
      keys: { p256dh: keys1.p256dh, auth: keys1.auth },
    });
    h.push.upsertSubscription(paired2.device.id, {
      endpoint: `${fake.baseUrl}/sub/orphan`,
      keys: { p256dh: keys2.p256dh, auth: keys2.auth },
    });
    expect(h.push.subscriptionCount()).toBe(2);

    // 模拟崩溃导致 push.json 仍留着 paired2，但 remote-devices.json 里已没有 paired2
    h.push.dispose();
    h.remoteDevices.remove(paired2.device.id, { kind: "local" });
    const rawBefore = JSON.parse(readFileSync(h.pushFile, "utf8")) as { subscriptions: Array<{ deviceId: string }> };
    expect(rawBefore.subscriptions.map((s) => s.deviceId).sort()).toEqual([paired1.device.id, paired2.device.id].sort());

    const reloaded = new PushService({
      allowLoopbackHttpEndpoint: true,
      filePath: h.pushFile,
      fetch: h.proxyClient.fetch,
      attention: h.attention,
      broker: h.broker,
      remoteDevices: h.remoteDevices,
      sessions: h.sessions,
      log: () => undefined,
    });
    cleanups.push(() => reloaded.dispose());

    expect(reloaded.subscriptionCount()).toBe(1);
    expect(reloaded.getSubscription(paired1.device.id)).not.toBeNull();
    expect(reloaded.getSubscription(paired2.device.id)).toBeNull();

    const rawAfter = JSON.parse(readFileSync(h.pushFile, "utf8")) as { subscriptions: Array<{ deviceId: string }> };
    expect(rawAfter.subscriptions.map((s) => s.deviceId)).toEqual([paired1.device.id]);
  });

  it("配对设备被移除或清空时自动删除对应推送订阅", async () => {
    const fake = await startFakePushServer();
    const h = createPushHarness();
    const keys1 = generateSubscriberKeys();
    const keys2 = generateSubscriberKeys();

    const code1 = h.remoteDevices.mintPairingCode({ kind: "local" }).code;
    const paired1 = h.remoteDevices.exchange(code1, "iPhone Safari")!;
    const code2 = h.remoteDevices.mintPairingCode({ kind: "local" }).code;
    const paired2 = h.remoteDevices.exchange(code2, "iPad Safari")!;

    h.push.upsertSubscription(paired1.device.id, {
      endpoint: `${fake.baseUrl}/sub/1`,
      keys: { p256dh: keys1.p256dh, auth: keys1.auth },
    });
    h.push.upsertSubscription(paired2.device.id, {
      endpoint: `${fake.baseUrl}/sub/2`,
      keys: { p256dh: keys2.p256dh, auth: keys2.auth },
    });
    expect(h.push.subscriptionCount()).toBe(2);

    // 移除单台设备
    h.remoteDevices.remove(paired1.device.id, { kind: "local" });
    expect(h.push.getSubscription(paired1.device.id)).toBeNull();
    expect(h.push.getSubscription(paired2.device.id)).not.toBeNull();

    // 清空所有设备
    h.remoteDevices.clearAll();
    expect(h.push.subscriptionCount()).toBe(0);
  });
});
