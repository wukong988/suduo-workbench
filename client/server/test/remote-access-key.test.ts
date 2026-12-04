import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  RemoteAccessKeyState,
  RemoteDevicesResponse,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import {
  REMOTE_ACCESS_KEY_PATH,
  REMOTE_DEVICE_COOKIE,
  REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS,
  REMOTE_KEY_LOGIN_PATH,
} from "@suduo/client-contracts";
import {
  REMOTE_ACCESS_KEY_ALPHABET,
  REMOTE_ACCESS_KEY_FILE,
  REMOTE_ACCESS_KEY_GENERATED_LENGTH,
  REMOTE_KEY_GLOBAL_MAX_FAILURES,
  REMOTE_KEY_GLOBAL_PAUSE_MS,
  REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS,
  REMOTE_KEY_SOURCE_LOCK_MS,
  REMOTE_KEY_SOURCE_MAX_FAILURES,
  RemoteAccessKeyService,
  generateRemoteAccessKey,
} from "../src/application/remote-access/remote-access-key.js";
import {
  REMOTE_DEVICES_FILE,
  RemoteDeviceService,
} from "../src/application/remote-access/remote-devices.js";
import { removeStaleTempFiles } from "../src/application/secrets/local-secret-store.js";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import { LoopbackGuard } from "../src/infrastructure/http/loopback-guard.js";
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

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string | null {
  const headers =
    setCookieHeader === undefined ? [] : Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const header of headers) {
    const first = header.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return null;
}

function setupKeyAuthHttp(options: {
  now?: () => number;
  logLines?: string[];
} = {}) {
  const secretsDir = createTempDir("suduo-remote-key-");
  const devicesFile = join(secretsDir, REMOTE_DEVICES_FILE);
  const keyFile = join(secretsDir, REMOTE_ACCESS_KEY_FILE);
  const remoteDevices = new RemoteDeviceService({
    filePath: devicesFile,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const remoteAccessKey = new RemoteAccessKeyService({
    filePath: keyFile,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const localAuth = new LocalAuth({
    key: "local-secret-key-0123456789",
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const context = createMinimalHttpContext(new IdleRuntime(), {
    requestGuard: new LoopbackGuard({ remoteHost: () => REMOTE_DOMAIN }),
    localAuth,
    remoteDevices,
    remoteAccessKey,
    remoteHost: () => REMOTE_DOMAIN,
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
  return {
    server: context.server,
    secretsDir,
    devicesFile,
    keyFile,
    remoteDevices,
    remoteAccessKey,
    localAuth,
  };
}

describe("RemoteAccessKeyService 生成、校验、存储与清理", () => {
  it("生成的密钥固定 6 位且仅使用去掉 0/O/1/I/L 的字母表", () => {
    const allowed = new Set(REMOTE_ACCESS_KEY_ALPHABET.split(""));
    for (const ambiguous of ["0", "O", "1", "I", "L"]) {
      expect(allowed.has(ambiguous)).toBe(false);
    }
    for (let i = 0; i < 200; i += 1) {
      const key = generateRemoteAccessKey();
      expect(key).toHaveLength(REMOTE_ACCESS_KEY_GENERATED_LENGTH);
      for (const ch of key) {
        expect(allowed.has(ch)).toBe(true);
      }
    }
  });

  it("自设密钥校验：太短、缺字母、缺数字、超长均拒绝，合法值规整为大写并持久化 600", () => {
    const dir = createTempDir("suduo-key-svc-");
    const filePath = join(dir, REMOTE_ACCESS_KEY_FILE);
    const service = new RemoteAccessKeyService({ filePath });

    expect(() => service.setKey("ab12")).toThrow();
    expect(() => service.setKey("ABCDEF")).toThrow();
    expect(() => service.setKey("123456")).toThrow();
    expect(() => service.setKey("a1".repeat(33))).toThrow();

    const state = service.setKey("  ab 12 cd ");
    expect(state.key).toBe("AB12CD");
    expect(state.custom).toBe(true);
    expect(state.enabled).toBe(true);
    expect(state.paused).toBeNull();

    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    // 重启后从磁盘读回，并支持规整后大小写不敏感匹配
    const reloaded = new RemoteAccessKeyService({ filePath });
    expect(reloaded.getState().key).toBe("AB12CD");
    expect(reloaded.verifyAttempt("ab 12 cd", "1.2.3.4").outcome).toBe("ok");
    expect(reloaded.verifyAttempt("AB12CD", "1.2.3.4").outcome).toBe("ok");
    expect(reloaded.verifyAttempt("AB12CE", "1.2.3.4").outcome).toBe("invalid");
  });

  it("removeStaleTempFiles 清理 remote-access-key.json 残留临时文件", () => {
    const dir = createTempDir("suduo-key-tmp-");
    const stale = join(dir, `${REMOTE_ACCESS_KEY_FILE}.11111111-2222-3333-4444-555555555555.tmp`);
    const other = join(dir, "other.json.11111111-2222-3333-4444-555555555555.tmp");
    writeFileSync(stale, "{}", "utf8");
    writeFileSync(other, "{}", "utf8");

    removeStaleTempFiles(dir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("来源限速表回收：超过 15 分钟无新失败的未锁定记录自动清零，超上限按最早插入顺序淘汰", () => {
    const dir = createTempDir("suduo-key-prune-");
    let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    const service = new RemoteAccessKeyService({
      filePath: join(dir, REMOTE_ACCESS_KEY_FILE),
      now: () => nowMs,
      maxSourceEntries: 3,
    });
    service.setKey("AB12CD");

    // 1. 未锁定记录超过 15 分钟无新失败 -> 自动清零回收，再错 1 次不会触发锁定
    for (let i = 0; i < REMOTE_KEY_SOURCE_MAX_FAILURES - 1; i += 1) {
      expect(service.verifyAttempt("WRONG1", "198.51.100.10").outcome).toBe("invalid");
    }
    nowMs += REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS;
    expect(service.verifyAttempt("WRONG1", "198.51.100.10").outcome).toBe("invalid");
    expect(service.verifyAttempt("AB12CD", "198.51.100.10").outcome).toBe("ok");

    // 对照：未满 15 分钟继续错第 5 次仍触发锁定
    nowMs += REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS;
    for (let i = 0; i < REMOTE_KEY_SOURCE_MAX_FAILURES - 1; i += 1) {
      expect(service.verifyAttempt("WRONG2", "198.51.100.11").outcome).toBe("invalid");
    }
    nowMs += REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS - 1_000;
    expect(service.verifyAttempt("WRONG2", "198.51.100.11").outcome).toBe("invalid");
    expect(service.verifyAttempt("AB12CD", "198.51.100.11").outcome).toBe("locked");

    // 2. 超过 maxSourceEntries(3) 时按最早插入顺序淘汰
    service.unpause();
    nowMs += REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS;
    for (let i = 0; i < REMOTE_KEY_SOURCE_MAX_FAILURES - 1; i += 1) {
      expect(service.verifyAttempt("WRONG3", "198.51.100.21").outcome).toBe("invalid");
    }
    expect(service.verifyAttempt("WRONG3", "198.51.100.22").outcome).toBe("invalid");
    expect(service.verifyAttempt("WRONG3", "198.51.100.23").outcome).toBe("invalid");
    // 第 4 个来源插入后，最早插入的 198.51.100.21 被淘汰
    expect(service.verifyAttempt("WRONG3", "198.51.100.24").outcome).toBe("invalid");
    // 198.51.100.21 已被淘汰，因此再错 1 次不触发第 5 次锁定，紧接输对密钥仍可通过
    expect(service.verifyAttempt("WRONG3", "198.51.100.21").outcome).toBe("invalid");
    expect(service.verifyAttempt("AB12CD", "198.51.100.21").outcome).toBe("ok");
  });
});

describe("POST /auth/key 路由、守卫、Cookie、活动记录与日志脱敏", () => {
  it("本机请求 404，远程 Origin 错 403", async () => {
    const { server, remoteAccessKey } = setupKeyAuthHttp();
    remoteAccessKey.setKey("AB12CD");

    const localRes = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: { ...LOCAL_WRITE, "content-type": "application/x-www-form-urlencoded" },
      payload: "password=AB12CD",
    });
    expect(localRes.statusCode).toBe(404);

    const badOrigin = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_HOST,
        origin: "https://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "password=AB12CD",
    });
    expect(badOrigin.statusCode).toBe(403);
  });

  it("正确密钥（大小写不敏感）签发设备 Cookie、记 key_login 且重启后可持久化读回 pairedBy=key", async () => {
    const logLines: string[] = [];
    const { server, devicesFile, remoteAccessKey, remoteDevices } = setupKeyAuthHttp({ logLines });
    remoteAccessKey.setKey("K9M2PX");

    const receivedActivity: Array<{ action: string; detail: string | null }> = [];
    remoteDevices.subscribeActivity((a) => receivedActivity.push({ action: a.action, detail: a.detail }));

    const loginRes = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
        "cf-connecting-ip": "203.0.113.10",
      },
      payload: "username=SuDuo&password=k9+m2px&name=My+Phone",
    });

    expect(loginRes.statusCode).toBe(303);
    expect(loginRes.headers.location).toBe("/");
    const setCookie = String(loginRes.headers["set-cookie"]);
    expect(setCookie).toContain(`${REMOTE_DEVICE_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain(`Max-Age=${String(REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS)}`);

    const token = extractCookieValue(loginRes.headers["set-cookie"], REMOTE_DEVICE_COOKIE);
    expect(token).not.toBeNull();

    // 设备凭据可直接调接口
    const devicesRes = await server.inject({
      method: "GET",
      url: "/api/v1/remote-access/devices",
      headers: { ...REMOTE_HOST, cookie: `${REMOTE_DEVICE_COOKIE}=${token!}` },
    });
    expect(devicesRes.statusCode).toBe(200);
    const body = devicesRes.json<RemoteDevicesResponse>();
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]?.name).toBe("My Phone");
    expect(body.devices[0]?.pairedBy).toEqual({ kind: "key" });
    expect(body.devices[0]?.current).toBe(true);
    expect(receivedActivity).toEqual([{ action: "key_login", detail: "My Phone" }]);

    // 未填 name 时由 UA 推断
    const uaRes = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
      },
      payload: "password=K9M2PX",
    });
    expect(uaRes.statusCode).toBe(303);
    expect(uaRes.headers.location).toBe("/");
    expect(remoteDevices.list(null).devices[1]?.name).toBe("iPhone · Safari");

    // 写入磁盘后重新实例化 RemoteDeviceService，pairedBy.kind="key" 与 key_login 活动均能完整读回
    const reloaded = new RemoteDeviceService({ filePath: devicesFile });
    const reloadedList = reloaded.list(null);
    expect(reloadedList.devices).toHaveLength(2);
    expect(reloadedList.devices[0]?.pairedBy).toEqual({ kind: "key" });
    expect(reloadedList.activity[0]?.action).toBe("key_login");

    // 请求日志里绝不出现密钥明文
    const joinedLogs = logLines.join("\n");
    expect(joinedLogs).not.toContain("K9M2PX");
    expect(joinedLogs).not.toContain("k9");
  });

  it("错密钥 303 到 /?keyError=1；密钥关闭时视为错但不计入限速", async () => {
    const { server, remoteAccessKey } = setupKeyAuthHttp();
    remoteAccessKey.setKey("AB12CD");
    remoteAccessKey.setEnabled(false);

    // 连续试 12 次（超过单来源 5 次与全局 10 次），因为关闭了，不应触发锁定或暂停
    for (let i = 0; i < 12; i += 1) {
      const res = await server.inject({
        method: "POST",
        url: REMOTE_KEY_LOGIN_PATH,
        headers: {
          ...REMOTE_WRITE,
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "198.51.100.5",
        },
        payload: "password=AB12CD",
      });
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe("/?keyError=1");
    }

    // 重新开启后立刻可以用正确密钥登录
    remoteAccessKey.setEnabled(true);
    expect(remoteAccessKey.getState().paused).toBeNull();
    const ok = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.5",
      },
      payload: "password=AB12CD",
    });
    expect(ok.statusCode).toBe(303);
    expect(ok.headers.location).toBe("/");
  });

  it("同来源连续错 5 次锁 15 分钟、成功清零、15 分钟后自动解锁（假时钟）", async () => {
    let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    const { server, remoteAccessKey } = setupKeyAuthHttp({ now: () => nowMs });
    remoteAccessKey.setKey("AB12CD");

    const post = (password: string, ip?: string) =>
      server.inject({
        method: "POST",
        url: REMOTE_KEY_LOGIN_PATH,
        headers: {
          ...REMOTE_WRITE,
          "content-type": "application/x-www-form-urlencoded",
          ...(ip === undefined ? {} : { "cf-connecting-ip": ip }),
        },
        payload: `password=${encodeURIComponent(password)}`,
      });

    // 错 4 次后成功一次 → 计数清零
    for (let i = 0; i < REMOTE_KEY_SOURCE_MAX_FAILURES - 1; i += 1) {
      expect((await post("WRONG1", "198.51.100.1")).headers.location).toBe("/?keyError=1");
    }
    expect((await post("AB12CD", "198.51.100.1")).headers.location).toBe("/");

    // 再错 4 次仍未锁，第 5 次错触发锁定
    for (let i = 0; i < REMOTE_KEY_SOURCE_MAX_FAILURES; i += 1) {
      expect((await post("WRONG2", "198.51.100.1")).headers.location).toBe("/?keyError=1");
    }

    // 锁定期间即使输对密钥也回 locked；另一来源不受影响
    expect((await post("AB12CD", "198.51.100.1")).headers.location).toBe("/?keyError=locked");
    expect((await post("AB12CD", "198.51.100.2")).headers.location).toBe("/");

    // 未满 15 分钟仍锁定
    nowMs += REMOTE_KEY_SOURCE_LOCK_MS - 1_000;
    expect((await post("AB12CD", "198.51.100.1")).headers.location).toBe("/?keyError=locked");

    // 满 15 分钟自动解锁
    nowMs += 1_000;
    expect((await post("AB12CD", "198.51.100.1")).headers.location).toBe("/");

    // 不带 cf-connecting-ip 时按 remoteAddress 限速
    for (let i = 0; i < REMOTE_KEY_SOURCE_MAX_FAILURES; i += 1) {
      expect((await post("WRONG3")).headers.location).toBe("/?keyError=1");
    }
    expect((await post("AB12CD")).headers.location).toBe("/?keyError=locked");
  });

  it("全局 10 分钟内错 10 次暂停 30 分钟并记 key_login_paused，已登录设备不受影响，解除暂停后恢复", async () => {
    const nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    const { server, remoteAccessKey, remoteDevices, localAuth } = setupKeyAuthHttp({ now: () => nowMs });
    remoteAccessKey.setKey("AB12CD");

    // 先用正确密钥登录一台设备
    const firstLogin = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "203.0.113.99",
      },
      payload: "password=AB12CD&name=Existing+iPad",
    });
    const existingToken = extractCookieValue(firstLogin.headers["set-cookie"], REMOTE_DEVICE_COOKIE)!;

    const activities: Array<{ action: string; detail: string | null }> = [];
    remoteDevices.subscribeActivity((a) => activities.push({ action: a.action, detail: a.detail }));

    // 10 个不同来源各错 1 次 → 触发全局暂停 30 分钟
    for (let i = 0; i < REMOTE_KEY_GLOBAL_MAX_FAILURES; i += 1) {
      const res = await server.inject({
        method: "POST",
        url: REMOTE_KEY_LOGIN_PATH,
        headers: {
          ...REMOTE_WRITE,
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": `203.0.113.${String(i + 1)}`,
        },
        payload: "password=WRONG9",
      });
      expect(res.headers.location).toBe("/?keyError=1");
    }

    expect(activities).toContainEqual({ action: "key_login_paused", detail: null });
    const keyStateRes = await server.inject({
      method: "GET",
      url: REMOTE_ACCESS_KEY_PATH,
      headers: { ...LOCAL_HOST, authorization: localAuth.authorizationHeader() },
    });
    expect(keyStateRes.statusCode).toBe(200);
    const keyState = keyStateRes.json<RemoteAccessKeyState>();
    expect(keyState.paused).toEqual({
      until: new Date(nowMs + REMOTE_KEY_GLOBAL_PAUSE_MS).toISOString(),
    });

    // 全新来源用正确密钥也被拒（locked）
    const blockedRes = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "203.0.113.200",
      },
      payload: "password=AB12CD",
    });
    expect(blockedRes.headers.location).toBe("/?keyError=locked");

    // 已登录设备仍可正常访问接口
    const existingRes = await server.inject({
      method: "GET",
      url: "/api/v1/remote-access/devices",
      headers: { ...REMOTE_HOST, cookie: `${REMOTE_DEVICE_COOKIE}=${existingToken}` },
    });
    expect(existingRes.statusCode).toBe(200);

    // 解除暂停清空所有计数
    const unpauseRes = await server.inject({
      method: "POST",
      url: REMOTE_ACCESS_KEY_PATH,
      headers: { ...LOCAL_WRITE, authorization: localAuth.authorizationHeader() },
      payload: { action: "unpause" },
    });
    expect(unpauseRes.statusCode).toBe(200);
    expect(unpauseRes.json<RemoteAccessKeyState>().paused).toBeNull();

    // 解除后立即可登录
    const afterUnpause = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "203.0.113.200",
      },
      payload: "password=AB12CD",
    });
    expect(afterUnpause.headers.location).toBe("/");
  });

  it("管理接口：重新生成/自设后旧密钥失效且已登录设备仍可用，远程调用记操作记录且日志不泄露密钥", async () => {
    const logLines: string[] = [];
    const { server, remoteAccessKey, remoteDevices } = setupKeyAuthHttp({ logLines });
    remoteAccessKey.setKey("OLD123");

    const loginRes = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: {
        ...REMOTE_WRITE,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "password=OLD123&name=Admin+Pad",
    });
    const deviceToken = extractCookieValue(loginRes.headers["set-cookie"], REMOTE_DEVICE_COOKIE)!;

    // 远程调用重新生成
    const regenRes = await server.inject({
      method: "POST",
      url: REMOTE_ACCESS_KEY_PATH,
      headers: { ...REMOTE_WRITE, cookie: `${REMOTE_DEVICE_COOKIE}=${deviceToken}` },
      payload: { action: "regenerate" },
    });
    expect(regenRes.statusCode).toBe(200);
    const regenerated = regenRes.json<RemoteAccessKeyState>();
    expect(regenerated.key).not.toBe("OLD123");
    expect(regenerated.custom).toBe(false);

    // 旧密钥立即失效
    const oldAttempt = await server.inject({
      method: "POST",
      url: REMOTE_KEY_LOGIN_PATH,
      headers: { ...REMOTE_WRITE, "content-type": "application/x-www-form-urlencoded" },
      payload: "password=OLD123",
    });
    expect(oldAttempt.headers.location).toBe("/?keyError=1");

    // 远程调用自定义密钥
    const setRes = await server.inject({
      method: "POST",
      url: REMOTE_ACCESS_KEY_PATH,
      headers: { ...REMOTE_WRITE, cookie: `${REMOTE_DEVICE_COOKIE}=${deviceToken}` },
      payload: { action: "set", key: "MySecret99" },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json<RemoteAccessKeyState>().key).toBe("MYSECRET99");

    // 已登录设备仍然正常可用
    const getRes = await server.inject({
      method: "GET",
      url: REMOTE_ACCESS_KEY_PATH,
      headers: { ...REMOTE_HOST, cookie: `${REMOTE_DEVICE_COOKIE}=${deviceToken}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json<RemoteAccessKeyState>().key).toBe("MYSECRET99");

    // 远程调用记下 key_regenerate 与 key_set（detail 不含密钥）
    const actions = remoteDevices.list(null).activity.map((item) => ({
      action: item.action,
      detail: item.detail,
    }));
    expect(actions).toContainEqual({ action: "key_regenerate", detail: null });
    expect(actions).toContainEqual({ action: "key_set", detail: null });

    // 日志里绝不含自定义密钥或重新生成的密钥
    const joinedLogs = logLines.join("\n");
    expect(joinedLogs).not.toContain("OLD123");
    expect(joinedLogs).not.toContain("MYSECRET99");
    expect(joinedLogs).not.toContain("MySecret99");
    expect(joinedLogs).not.toContain(regenerated.key);
  });
});

describe("与 RemoteAccessService 联动：首次建隧道自动生成密钥，关闭与解绑保留密钥", () => {
  it("首次建隧道成功时自动生成 6 位密钥，关闭隧道与解绑后密钥保留", async () => {
    const dir = createTempDir("suduo-key-app-");
    const binDir = join(dir, "bin");
    const fakeScript = join(binDir, "cloudflared");
    rmSync(binDir, { recursive: true, force: true });
    mkdtempSync(join(dir, "keep-"));
    const fs = await import("node:fs");
    fs.mkdirSync(binDir, { recursive: true });
    writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("cloudflared version 2026.2.0 (built 2026-02-01)");
  process.exit(0);
}
if (args.includes("login")) {
  console.error("https://dash.cloudflare.com/argotunnel?aud=test&callback=https://login.cloudflareaccess.org/test");
  const certDir = path.join(process.env.HOME, ".cloudflared");
  fs.mkdirSync(certDir, { recursive: true });
  fs.writeFileSync(path.join(certDir, "cert.pem"), "FAKE-CERT");
  process.exit(0);
}
if (args.includes("create")) {
  const credIdx = args.indexOf("--credentials-file");
  if (credIdx >= 0) {
    fs.writeFileSync(args[credIdx + 1], JSON.stringify({ TunnelID: "11111111-2222-3333-4444-555555555555" }));
  }
  console.log(JSON.stringify({ id: "11111111-2222-3333-4444-555555555555" }));
  process.exit(0);
}
if (args.includes("route")) {
  console.log("Added CNAME");
  process.exit(0);
}
if (args.includes("run")) {
  console.error("INF Registered tunnel connection connIndex=0");
  setInterval(() => {}, 60000);
}
if (args.includes("delete")) {
  process.exit(0);
}
`,
      "utf8",
    );
    chmodSync(fakeScript, 0o755);

    const app = createSuDuoApplication({
      databasePath: join(dir, "suduo.db"),
      dataDir: dir,
      codexBin: "codex",
      settingsFile: join(dir, "settings.json"),
      secretsFile: join(dir, "secrets", "access.json"),
      v2DataDirectory: join(dir, "requirements-v2"),
      prewarmAgents: false,
      remoteAccess: {
        env: () => ({ ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` }),
        isExecutable: (candidate) => candidate.startsWith(binDir) && existsSync(candidate),
      },
    });
    contexts.push(app);

    const keyFile = join(dir, "secrets", REMOTE_ACCESS_KEY_FILE);
    expect(app.remoteAccessKey.hasKey()).toBe(false);
    expect(existsSync(keyFile)).toBe(false);

    await app.remoteAccess.startLogin();
    const deadline = Date.now() + 5_000;
    while (app.remoteAccess.snapshot().status !== "no_tunnel" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(app.remoteAccess.snapshot().status).toBe("no_tunnel");

    await app.remoteAccess.createTunnel({ hostname: "su.example.test" });
    expect(app.remoteAccessKey.hasKey()).toBe(true);
    expect(existsSync(keyFile)).toBe(true);
    const generatedKey = app.remoteAccessKey.getState().key;
    expect(generatedKey).toHaveLength(6);

    // 关掉远程访问与解除绑定后密钥仍保留
    await app.remoteAccess.setEnabled(false);
    expect(app.remoteAccessKey.getState().key).toBe(generatedKey);
    await app.remoteAccess.unbind();
    expect(existsSync(keyFile)).toBe(true);
    expect(app.remoteAccessKey.getState().key).toBe(generatedKey);
    expect(readFileSync(keyFile, "utf8")).toContain(generatedKey);
  });
});
