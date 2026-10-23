import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, LarkConnectionDto, LarkLoginStatusDto, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { ApiError } from "../src/application/api-error.js";
import { LARK_APP_SECRET_REF, LarkAuth, maskAppId, type LarkAuthDependencies } from "../src/application/lark/lark-auth.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { SettingsService } from "../src/application/settings-service.js";
import { LarkApiError } from "../src/infrastructure/lark/lark-errors.js";
import { redactSecrets } from "../src/infrastructure/lark/lark-http.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";
import { FAKE_APP_ID, FAKE_APP_SECRET, FAKE_DEVICE_CODE, FAKE_USER_CODE, FAKE_VERIFICATION_URI, FakeLark, fakeFetch } from "./helpers/fake-lark.js";

/**
 * Lark 账号（需求看板接入 Lark X2；技术设计第五节「单元（本机，Lark 账号）」与「集成（本机，假 Lark 服务）」）：
 * 设备授权轮询、代次号、多进程 20073、只改 Secret、脱敏、续期单飞与先写盘、续期错误码映射、主动续期、退出与撤销、
 * 缺失权限与连接状态、本机接口。全部对着本地假 Lark，从不访问真实的 Lark。
 */

interface Context {
  fake: FakeLark;
  dir: string;
  settings: SettingsService;
  secrets: LocalSecretStore;
  auth: LarkAuth;
  logs: Record<string, unknown>[];
  sessionFile: string;
  /** 给 now() 加的偏移（毫秒），模拟时间流逝。 */
  advance(ms: number): void;
}

const contexts: Context[] = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) {
    await context.auth.dispose();
    await context.fake.close();
    rmSync(context.dir, { recursive: true, force: true });
  }
});

async function setup(options: Partial<LarkAuthDependencies> = {}, shared?: { dir: string; fake: FakeLark }): Promise<Context> {
  const fake = shared?.fake ?? (await new FakeLark().start());
  const dir = shared?.dir ?? mkdtempSync(join(tmpdir(), "suduo-lark-"));
  const settings = new SettingsService(join(dir, "settings.json"));
  const secrets = new LocalSecretStore(join(dir, "secrets", "access.json"), Date.now, () => undefined);
  const logs: Record<string, unknown>[] = [];
  const sessionFile = join(dir, "secrets", "lark-session.json");
  let offset = 0;
  const auth = new LarkAuth({
    settings,
    secrets,
    sessionFile,
    fetch: fakeFetch(fake),
    endpoints: () => ({ open: fake.base, accounts: fake.base }),
    pollUnitMs: 10,
    rereadDelayMs: 10,
    now: () => Date.now() + offset,
    log: (line) => logs.push(line),
    ...options,
  });
  const context: Context = { fake, dir, settings, secrets, auth, logs, sessionFile, advance: (ms) => (offset += ms) };
  if (shared === undefined) contexts.push(context);
  return context;
}

async function waitFor<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function putApp(context: Context, patch: Record<string, unknown> = {}): Promise<LarkConnectionDto> {
  return await context.auth.putApp({ site: "lark", appId: FAKE_APP_ID, appSecret: FAKE_APP_SECRET, ...patch });
}

async function signIn(context: Context, restart = false): Promise<LarkLoginStatusDto> {
  if (context.settings.larkApp() === null) await putApp(context);
  const started = await context.auth.startLogin({ restart });
  return await waitFor(() => context.auth.loginStatus(started.loginId), (status) => status.status !== "pending");
}

function session(context: Context): Record<string, unknown> {
  return JSON.parse(readFileSync(context.sessionFile, "utf8")) as Record<string, unknown>;
}

function everything(context: Context): string {
  return JSON.stringify(context.logs);
}

describe("Lark 应用设置", () => {
  it("站点与 App ID 存设置文件、App Secret 存本机密钥文件；读回只给掩码与是否已保存", async () => {
    const context = await setup();
    expect(context.auth.connection()).toMatchObject({ kind: "no_app", app: null, pendingLogin: null });
    const connection = await putApp(context);
    expect(connection).toMatchObject({
      kind: "signed_out",
      app: { site: "lark", appId: FAKE_APP_ID, appIdMasked: "cli_••••e5f6", secretSet: true, consoleUrl: `https://open.larksuite.com/app/${FAKE_APP_ID}` },
    });
    expect(JSON.stringify(connection)).not.toContain(FAKE_APP_SECRET);
    expect(JSON.parse(readFileSync(join(context.dir, "settings.json"), "utf8"))).toMatchObject({ lark: { site: "lark", appId: FAKE_APP_ID } });
    expect(readFileSync(join(context.dir, "settings.json"), "utf8")).not.toContain(FAKE_APP_SECRET);
    expect(context.secrets.get(LARK_APP_SECRET_REF)).toBe(FAKE_APP_SECRET);
    // 重启（新实例）后还在
    expect(new SettingsService(join(context.dir, "settings.json")).larkApp()).toEqual({ site: "lark", appId: FAKE_APP_ID });
    expect(maskAppId("short")).toBe("short");
  });

  it("输入校验：站点、App ID、首次必须给 App Secret；Secret 留空表示不改", async () => {
    const context = await setup();
    await expect(context.auth.putApp({ site: "jira", appId: "x", appSecret: "y" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(context.auth.putApp({ site: "lark", appId: "  ", appSecret: "y" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(context.auth.putApp({ site: "lark", appId: "a b", appSecret: "y" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(context.auth.putApp({ site: "lark", appId: FAKE_APP_ID })).rejects.toMatchObject({ statusCode: 400 });
    await putApp(context);
    await context.auth.putApp({ site: "lark", appId: FAKE_APP_ID, appSecret: "" });
    expect(context.secrets.get(LARK_APP_SECRET_REF)).toBe(FAKE_APP_SECRET);
  });

  it("App Secret 被手动删掉时回到 no_app，但应用（站点、App ID）仍带出来供表单回填", async () => {
    const context = await setup();
    await putApp(context);
    context.secrets.delete(LARK_APP_SECRET_REF);
    expect(context.auth.connection()).toMatchObject({ kind: "no_app", app: { appId: FAKE_APP_ID, secretSet: false } });
  });
});

describe("设备授权码登录（K16）", () => {
  it("申请授权码：Basic 请求头、client_id、scope 带 offline_access 与全部所需权限；授权页链接原样交出", async () => {
    const context = await setup();
    await putApp(context);
    const started = await context.auth.startLogin({});
    expect(started).toMatchObject({ userCode: FAKE_USER_CODE, verificationUri: FAKE_VERIFICATION_URI });
    expect(started.expiresAt).toBeGreaterThan(Date.now());
    const request = context.fake.requests.find((item) => item.path === "/oauth/v1/device_authorization")!;
    expect(request.headers.authorization).toBe(`Basic ${Buffer.from(`${FAKE_APP_ID}:${FAKE_APP_SECRET}`).toString("base64")}`);
    expect(request.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(request.fields["client_id"]).toBe(FAKE_APP_ID);
    // 必需的四项 + 可选的评论权限（Lark 行评论需求 D5）。
    expect(request.fields["scope"]!.split(" ").sort()).toEqual([
      "bitable:app",
      "contact:user.basic_profile:readonly",
      "docs:document.comment:create",
      "docs:document.comment:read",
      "docx:document:readonly",
      "offline_access",
      "wiki:wiki:readonly",
    ]);
    expect(context.auth.connection().pendingLogin).toEqual(started);
  });

  it("Lark 不认这次申请（如可选的评论权限在开发者后台没开通）：只申请必需的再试一次；缺的权限登录后列出", async () => {
    const context = await setup();
    await putApp(context);
    let calls = 0;
    context.fake.on("POST /oauth/v1/device_authorization", (request) => {
      calls += 1;
      if ((request.fields["scope"] ?? "").includes("docs:document.comment:read")) return { status: 400, json: { code: 20027, error: "invalid_scope", error_description: "scope not enabled" } };
      return {
        json: { device_code: "dev-code-retry", user_code: FAKE_USER_CODE, verification_uri_complete: FAKE_VERIFICATION_URI, expires_in: 600, interval: 5 },
      };
    });
    const started = await context.auth.startLogin({});
    expect(started.userCode).toBe(FAKE_USER_CODE);
    expect(calls).toBe(2);
    const retried = context.fake.requests.filter((item) => item.path === "/oauth/v1/device_authorization")[1]!;
    expect(retried.fields["scope"]!.split(" ").sort()).toEqual(["bitable:app", "docx:document:readonly", "offline_access", "wiki:wiki:readonly"]);
  });

  it("登录弹窗「只申请基础权限」：basicOnly 时只申请必需的四项；参数类型不对 400", async () => {
    const context = await setup();
    await putApp(context);
    await context.auth.startLogin({ basicOnly: true });
    const request = context.fake.requests.find((item) => item.path === "/oauth/v1/device_authorization")!;
    expect(request.fields["scope"]!.split(" ").sort()).toEqual(["bitable:app", "docx:document:readonly", "offline_access", "wiki:wiki:readonly"]);
    await expect(context.auth.startLogin({ restart: true, basicOnly: "yes" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("应用本身有问题（app_error）：不换权限重试", async () => {
    const context = await setup();
    await putApp(context);
    context.fake.on("POST /oauth/v1/device_authorization", () => ({ status: 400, json: { code: 20002, error: "invalid_client", error_description: "invalid secret" } }));
    await expect(context.auth.startLogin({})).rejects.toMatchObject({ code: "LARK_APP_ERROR" });
    expect(context.fake.count("POST /oauth/v1/device_authorization")).toBe(1);
  });

  it("轮询：pending 继续，拿到令牌后取账号信息（头像存成 data: 地址）、整体写入 lark-session.json（600）、状态 signed_in", async () => {
    const context = await setup();
    context.fake.devicePolls = [{ status: 400, json: { error: "authorization_pending" } }, { status: 400, json: { error: "authorization_pending" } }];
    const status = await signIn(context);
    expect(status).toMatchObject({ status: "succeeded", error: null, user: { name: "Sue", openId: "ou_0123456789", tenantKey: "tenant-1" } });
    expect(status.user!.avatarUrl).toMatch(/^data:image\/png;base64,/u);
    const polls = context.fake.requests.filter((item) => item.fields["grant_type"] === "urn:ietf:params:oauth:grant-type:device_code");
    expect(polls).toHaveLength(3);
    expect(polls[0]!.fields).toMatchObject({ device_code: FAKE_DEVICE_CODE, client_id: FAKE_APP_ID, client_secret: FAKE_APP_SECRET });

    const connection = context.auth.connection();
    expect(connection).toMatchObject({ kind: "signed_in", user: { name: "Sue" }, pendingLogin: null, reason: null, saveFailed: false });
    // 令牌给的是 offline_access bitable:app docx:document:readonly：缺知识库读取，以及可选的评论权限（Lark 行评论）
    expect(connection.missingScopes).toEqual(["wiki:wiki:readonly", "docs:document.comment:read", "docs:document.comment:create", "contact:user.basic_profile:readonly"]);
    expect(connection.grantedScopes).toContain("bitable:app");
    expect(connection.refreshExpiresAt).toBeGreaterThan(connection.accessExpiresAt!);
    if (process.platform !== "win32") expect(statSync(context.sessionFile).mode & 0o777).toBe(0o600);
    expect(session(context)).toMatchObject({ site: "lark", appId: FAKE_APP_ID, user: { openId: "ou_0123456789" } });
    // 令牌在登录会话文件里，不在共享的密钥文件里（K20）
    expect(readFileSync(join(context.dir, "secrets", "access.json"), "utf8")).not.toContain("ur-refresh");
  });

  it("slow_down 后间隔加 5 秒（测试里 1 秒 = 10 毫秒）", async () => {
    const context = await setup();
    context.fake.devicePolls = [{ status: 400, json: { error: "slow_down" } }, { status: 400, json: { error: "authorization_pending" } }];
    const times: number[] = [];
    context.fake.on("POST /oauth/v3/token", () => {
      times.push(Date.now());
      const next = context.fake.devicePolls.shift();
      return next ?? { json: { code: 0, ...context.fake.issue() } };
    });
    await signIn(context);
    expect(times).toHaveLength(3);
    // 初始 5 个单位（50ms）；slow_down 之后是 10 个单位（100ms）
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(90);
  });

  it("在授权页拒绝 → failed/denied；授权码失效 → failed/expired（expired_token 与 invalid_grant 都算）", async () => {
    const denied = await setup();
    denied.fake.devicePolls = [{ status: 400, json: { error: "access_denied" } }];
    expect(await signIn(denied)).toMatchObject({ status: "failed", error: "denied" });
    expect(denied.auth.connection().kind).toBe("signed_out");

    const expired = await setup();
    expired.fake.devicePolls = [{ status: 400, json: { error: "expired_token" } }];
    expect(await signIn(expired)).toMatchObject({ status: "failed", error: "expired" });
    expired.fake.devicePolls = [{ status: 400, json: { error: "invalid_grant" } }];
    expect(await signIn(expired, true)).toMatchObject({ status: "failed", error: "expired" });
  });

  it("到了 expires_in 还没授权：按时结束为 expired，不再轮询", async () => {
    const context = await setup();
    context.fake.on("POST /oauth/v1/device_authorization", () => ({
      json: { device_code: FAKE_DEVICE_CODE, user_code: FAKE_USER_CODE, verification_uri_complete: FAKE_VERIFICATION_URI, expires_in: 15, interval: 5 },
    }));
    context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { error: "authorization_pending" } }));
    expect(await signIn(context)).toMatchObject({ status: "failed", error: "expired" });
    const count = context.fake.count("POST /oauth/v3/token");
    await sleep(120);
    expect(context.fake.count("POST /oauth/v3/token")).toBe(count);
  });

  it("轮询遇到网络错误（断开、5xx、不是 JSON）继续轮询，期间 retrying 为 true，之后照常成功", async () => {
    const context = await setup();
    context.fake.devicePolls = [{ destroy: true }, { status: 502, raw: "bad gateway" }, { status: 200, raw: "<html>" }];
    await putApp(context);
    const started = await context.auth.startLogin({});
    await waitFor(() => context.auth.loginStatus(started.loginId), (status) => status.retrying);
    const done = await waitFor(() => context.auth.loginStatus(started.loginId), (status) => status.status !== "pending");
    expect(done).toMatchObject({ status: "succeeded", retrying: false });
    expect(context.auth.connection().kind).toBe("signed_in");
  });

  it("已有进行中的登录时 POST 返回同一个（两个标签页）；restart 才重开，旧的取消", async () => {
    const context = await setup();
    context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { error: "authorization_pending" } }));
    await putApp(context);
    const first = await context.auth.startLogin({});
    const again = await context.auth.startLogin({});
    expect(again.loginId).toBe(first.loginId);
    expect(context.fake.count("POST /oauth/v1/device_authorization")).toBe(1);
    // 两个标签页同时点：申请期间另一个已经开好了，用那一个
    const [a, b] = await Promise.all([context.auth.startLogin({ restart: true }), context.auth.startLogin({})]);
    expect(context.auth.loginStatus(first.loginId).status).toBe("cancelled");
    expect(new Set([a.loginId, b.loginId]).size).toBeLessThanOrEqual(2);
    const current = context.auth.connection().pendingLogin!;
    expect([a.loginId, b.loginId]).toContain(current.loginId);
    await expect(context.auth.startLogin({ restart: "yes" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("取消：停止轮询；取消时正好拿到的令牌被丢弃并撤销，不写登录会话", async () => {
    const context = await setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let issued: { refresh_token: string } | null = null;
    context.fake.on("POST /oauth/v3/token", async () => {
      await gate;
      issued = context.fake.issue();
      return { json: { code: 0, ...issued } };
    });
    await putApp(context);
    const started = await context.auth.startLogin({});
    await waitFor(() => context.fake.count("POST /oauth/v3/token"), (count) => count === 1);
    expect(context.auth.cancelLogin(started.loginId).status).toBe("cancelled");
    release();
    await waitFor(() => context.fake.revoked.length, (count) => count === 1);
    expect(context.fake.revoked).toEqual([issued!.refresh_token]);
    expect(existsSync(context.sessionFile)).toBe(false);
    expect(context.auth.connection().kind).toBe("signed_out");
    expect(context.fake.count("POST /oauth/v3/token")).toBe(1);
  });

  it("应用有问题：申请授权码时 invalid_client → 400 LARK_APP_ERROR，连接状态 app_error；改应用后清掉", async () => {
    const context = await setup();
    context.fake.on("POST /oauth/v1/device_authorization", () => ({ status: 401, json: { error: "invalid_client", error_description: "bad secret" } }));
    await putApp(context);
    const error = await context.auth.startLogin({}).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ statusCode: 400, code: "LARK_APP_ERROR", details: { reason: "invalid_secret" } });
    expect(context.auth.connection()).toMatchObject({ kind: "app_error", reason: "invalid_secret" });
    await putApp(context, { appSecret: "another-secret-value" });
    expect(context.auth.connection().kind).toBe("signed_out");
  });

  it("轮询时应用有问题（数字错误码 20010）→ failed/app_error 带原因", async () => {
    const context = await setup();
    context.fake.devicePolls = [{ status: 400, json: { code: 20010, error: "unauthorized_client", error_description: "user not in availability" } }];
    expect(await signIn(context)).toMatchObject({ status: "failed", error: "app_error", appErrorReason: "not_available" });
  });

  it("没设置应用时开始登录：409 LARK_NOT_CONFIGURED；连不上 Lark：503，说明里没有密钥", async () => {
    const context = await setup();
    await expect(context.auth.startLogin({})).rejects.toMatchObject({ statusCode: 409, code: "LARK_NOT_CONFIGURED" });
    await putApp(context);
    const offline = await setup({
      fetch: async () => {
        throw new TypeError("fetch failed", { cause: new Error(`connect ECONNREFUSED with Basic abc123== client_secret=${FAKE_APP_SECRET}`) });
      },
    });
    await putApp(offline);
    const error = (await offline.auth.startLogin({}).catch((cause: unknown) => cause)) as ApiError;
    expect(error.statusCode).toBe(503);
    expect(error.localizedMessage("zh-CN")).not.toContain(FAKE_APP_SECRET);
    expect(error.localizedMessage("en")).not.toContain("abc123");
  });

  it("查进度：不认识的 loginId（或本机服务重启过）→ 404", async () => {
    const context = await setup();
    expect(() => context.auth.loginStatus("nope")).toThrow(ApiError);
    expect(() => context.auth.cancelLogin("nope")).toThrow(ApiError);
  });
});

describe("讨论任务读不到 Lark 的提醒（X5，需求 11.2）", () => {
  it("未登录时记下（since 不随再次出现改变）、登录后就没有；打不开这一行要等再读到才清；只在内存里", async () => {
    const context = await setup();
    await putApp(context);
    expect(context.auth.connection()).toMatchObject({ kind: "signed_out", roomTaskNotice: null });
    context.auth.noteRoomTaskRead({ reason: "signed_out", roomName: "注册流程简化 讨论", url: null });
    const first = context.auth.connection().roomTaskNotice!;
    expect(first).toMatchObject({ reason: "signed_out", roomName: "注册流程简化 讨论", url: null });
    context.advance(60_000);
    context.auth.noteRoomTaskRead({ reason: "signed_out", roomName: "另一个讨论", url: null });
    expect(context.auth.connection().roomTaskNotice).toMatchObject({ since: first.since, roomName: "另一个讨论" });
    await signIn(context);
    expect(context.auth.connection()).toMatchObject({ kind: "signed_in", roomTaskNotice: null });
    context.auth.noteRoomTaskRead({ reason: "no_access", roomName: "外部讨论", url: "https://acme.larksuite.com/record/recA" });
    expect(context.auth.connection().roomTaskNotice).toMatchObject({ reason: "no_access", url: "https://acme.larksuite.com/record/recA" });
    context.auth.noteRoomTaskRead(null);
    expect(context.auth.connection().roomTaskNotice).toBeNull();
  });
});

describe("令牌与续期（K17）", () => {
  it("续期单飞：并发调用只发一次续期；新 refresh token 先写盘再交出；旧的用一次即作废", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    const before = session(context);
    context.fake.accessExpiresIn = 7_200;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    context.fake.on("POST /oauth/v3/token", async (request) => {
      await gate;
      context.fake.off("POST /oauth/v3/token");
      const token = request.fields["refresh_token"]!;
      context.fake.liveRefresh.delete(token);
      return { json: { code: 0, ...context.fake.issue() } };
    });
    const calls = Promise.all([1, 2, 3, 4, 5].map(() => context.auth.accessToken()));
    await sleep(30);
    release();
    const tokens = await calls;
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).not.toBe(before["accessToken"]);
    const refreshCalls = context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token");
    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]!.headers["content-type"]).toContain("application/json");
    expect(refreshCalls[0]!.fields).toMatchObject({ refresh_token: before["refreshToken"], client_id: FAKE_APP_ID, client_secret: FAKE_APP_SECRET });
    // 交出时文件里已是新的
    const after = session(context);
    expect(after["accessToken"]).toBe(tokens[0]);
    expect(after["refreshToken"]).not.toBe(before["refreshToken"]);
    // 还新：不再续期
    await context.auth.accessToken();
    expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(1);
  });

  it("写盘失败：登录与续期的新令牌先留在内存继续用（不会拿作废的 refresh token 再续），连接状态 saveFailed 告知", async () => {
    const blocked = mkdtempSync(join(tmpdir(), "suduo-lark-blocked-"));
    writeFileSync(join(blocked, "not-a-dir"), "");
    try {
      const context = await setup({ sessionFile: join(blocked, "not-a-dir", "lark-session.json") });
      context.fake.accessExpiresIn = 60;
      expect(await signIn(context)).toMatchObject({ status: "succeeded" });
      expect(context.auth.connection()).toMatchObject({ kind: "signed_in", saveFailed: true, user: { name: "Sue" } });
      context.fake.accessExpiresIn = 7_200;
      const first = await context.auth.accessToken();
      const second = await context.auth.accessToken();
      expect(second).toBe(first);
      expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(1);
      expect(context.logs.some((line) => line["event"] === "suduo.lark.session_save_failed")).toBe(true);
    } finally {
      rmSync(blocked, { recursive: true, force: true });
    }
  });

  it("续期端点 20037 / 20064 / 20073 → needs_relogin（原因、时刻），之后不再打 Lark", async () => {
    for (const [code, reason] of [
      [20037, "expired"],
      [20064, "revoked"],
      [20073, "reused"],
    ] as const) {
      const context = await setup();
      context.fake.accessExpiresIn = 60;
      await signIn(context);
      context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { code, error: "invalid_grant", error_description: "x" } }));
      const error = await context.auth.accessToken().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(LarkApiError);
      expect(error).toMatchObject({ kind: "needs_relogin", reason });
      const connection = context.auth.connection();
      expect(connection).toMatchObject({ kind: "needs_relogin", reason, user: { name: "Sue" } });
      expect(connection.reloginSince).toBeGreaterThan(0);
      const count = context.fake.count("POST /oauth/v3/token");
      await expect(context.auth.accessToken()).rejects.toMatchObject({ kind: "needs_relogin" });
      expect(context.fake.count("POST /oauth/v3/token")).toBe(count);
      // 重新登录后恢复
      context.fake.off("POST /oauth/v3/token");
      context.fake.accessExpiresIn = 7_200;
      expect(await signIn(context)).toMatchObject({ status: "succeeded" });
      expect(context.auth.connection()).toMatchObject({ kind: "signed_in", reason: null, reloginSince: null });
    }
  });

  it("20074 → app_error refresh_disabled（保留令牌）；只改 App Secret 后清掉并用新 Secret 重试续期", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { code: 20074, msg: "app not allowed to refresh" } }));
    const result = await context.auth.accessToken().catch((cause: unknown) => cause);
    // 旧 access token 还有 60 秒：先用着（不打断），但状态告知应用有问题
    expect(typeof result).toBe("string");
    expect(context.auth.connection()).toMatchObject({ kind: "app_error", reason: "refresh_disabled" });
    expect(session(context)["refreshToken"]).toBeTruthy();
    context.fake.off("POST /oauth/v3/token");
    context.fake.accessExpiresIn = 7_200;
    const before = context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token").length;
    await putApp(context, { appSecret: "new-secret-after-reset" });
    expect(context.auth.connection().kind).toBe("signed_in");
    const refreshCalls = await waitFor(
      () => context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token"),
      (calls) => calls.length === before + 1,
    );
    expect(refreshCalls.at(-1)!.fields["client_secret"]).toBe("new-secret-after-reset");
    await waitFor(() => context.fake.liveAccess.has(String(session(context)["accessToken"])), (live) => live);
  });

  it("未知错误与网络错误：保留登录状态；旧 access token 还能用就先用；退避期内不反复打 Lark", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 180;
    await signIn(context);
    const old = session(context)["accessToken"];
    context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { error: "invalid_grant", error_description: "weird" } }));
    expect(await context.auth.accessToken()).toBe(old);
    expect(context.auth.connection().kind).toBe("signed_in");
    const count = context.fake.count("POST /oauth/v3/token");
    expect(await context.auth.accessToken()).toBe(old);
    expect(context.fake.count("POST /oauth/v3/token")).toBe(count);
    // 旧令牌也过期了：如实报「其他错误」，状态不变
    context.advance(10 * 60_000);
    await expect(context.auth.accessToken()).rejects.toMatchObject({ kind: "other" });
    expect(context.auth.connection().kind).toBe("signed_in");
    context.advance(2 * 60_000);
    context.fake.on("POST /oauth/v3/token", () => ({ destroy: true }));
    await expect(context.auth.accessToken()).rejects.toMatchObject({ kind: "network" });
    expect(context.auth.connection().kind).toBe("signed_in");
  });

  it("退避只约束后台续期：旧令牌快不能用时，用户操作照样立即再试", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    const old = session(context)["accessToken"];
    context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { error: "invalid_grant", error_description: "weird" } }));
    expect(await context.auth.accessToken()).toBe(old);
    const failures = context.fake.count("POST /oauth/v3/token");
    // 还在 60 秒退避期内，但旧令牌只剩 20 秒：照样去续，拿到新的
    context.advance(40_000);
    context.fake.on("POST /oauth/v3/token", () => ({ status: 200, json: { ...context.fake.issue(), code: 0 } }));
    const fresh = await context.auth.accessToken();
    expect(fresh).not.toBe(old);
    expect(context.fake.count("POST /oauth/v3/token")).toBe(failures + 1);
  });

  it("多个本机服务共用数据目录：收到 20073 先重读文件，已换成新的就直接用、不判需要重新登录", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    const first = session(context);
    // 另一个进程抢先续了：Lark 认为这个 refresh token 已用过；文件里已是新的一对
    context.fake.on("POST /oauth/v3/token", () => {
      const fresh = context.fake.issue();
      writeFileSync(context.sessionFile, JSON.stringify({ ...first, accessToken: fresh.access_token, refreshToken: fresh.refresh_token, accessExpiresAt: Date.now() + 7_200_000 }));
      return { status: 400, json: { code: 20073, error: "invalid_grant" } };
    });
    const token = await context.auth.accessToken();
    expect(token).toBe(session(context)["accessToken"]);
    expect(context.auth.connection().kind).toBe("signed_in");
  });

  it("20073 后文件里的 refresh token 换过、但 access token 也快过期：用新的 refresh token 再续一次", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    const first = session(context);
    let calls = 0;
    context.fake.on("POST /oauth/v3/token", (request) => {
      calls += 1;
      if (calls === 1) {
        const fresh = context.fake.issue();
        writeFileSync(context.sessionFile, JSON.stringify({ ...first, accessToken: fresh.access_token, refreshToken: fresh.refresh_token, accessExpiresAt: Date.now() + 1_000 }));
        return { status: 400, json: { code: 20073, error: "invalid_grant" } };
      }
      expect(request.fields["refresh_token"]).toBe(session(context)["refreshToken"]);
      context.fake.accessExpiresIn = 7_200;
      return { json: { code: 0, ...context.fake.issue() } };
    });
    const token = await context.auth.accessToken();
    expect(calls).toBe(2);
    expect(token).toBe(session(context)["accessToken"]);
    expect(context.auth.connection().kind).toBe("signed_in");
  });

  it("没登录 / 没设置应用：accessToken 抛 not_logged_in / not_configured", async () => {
    const context = await setup();
    await expect(context.auth.accessToken()).rejects.toMatchObject({ kind: "not_configured" });
    await putApp(context);
    await expect(context.auth.accessToken()).rejects.toMatchObject({ kind: "not_logged_in" });
  });

  it("recoverAccessToken：文件里已有更新的令牌就直接用，否则续期一次", async () => {
    const context = await setup();
    await signIn(context);
    const first = session(context);
    const rejected = String(first["accessToken"]);
    const fresh = await context.auth.recoverAccessToken(rejected);
    expect(fresh).not.toBe(rejected);
    expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(1);
    // 用的已是新的，而另一个调用方拿着旧的来报：直接给文件里的
    expect(await context.auth.recoverAccessToken(rejected)).toBe(fresh);
    expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(1);
  });
});

describe("代次号、退出、换账号与改应用（K18）", () => {
  it("退出：等进行中的续期结束，撤销最新的 refresh token，删本机登录会话", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    context.fake.accessExpiresIn = 7_200;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    context.fake.on("POST /oauth/v3/token", async (request) => {
      await gate;
      context.fake.liveRefresh.delete(request.fields["refresh_token"]!);
      return { json: { code: 0, ...context.fake.issue() } };
    });
    const pending = context.auth.accessToken();
    await sleep(20);
    const logout = context.auth.logout();
    await sleep(20);
    expect(context.fake.revoked).toEqual([]);
    release();
    expect(await logout).toEqual({ revoked: true });
    await pending;
    expect(context.fake.revoked).toHaveLength(1);
    expect(context.fake.revoked[0]).toMatch(/^ur-refresh-0002/u);
    expect(existsSync(context.sessionFile)).toBe(false);
    expect(context.auth.connection()).toMatchObject({ kind: "signed_out", user: null });
    const revoke = context.fake.requests.find((item) => item.path === "/oauth/v1/revoke")!;
    expect(revoke.fields).toMatchObject({ client_id: FAKE_APP_ID, client_secret: FAKE_APP_SECRET, token_type_hint: "refresh_token" });
  });

  it("撤销失败也删除本机登录，revoked 为 false", async () => {
    const context = await setup();
    await signIn(context);
    context.fake.on("POST /oauth/v1/revoke", () => ({ status: 500, json: { code: 1 } }));
    expect(await context.auth.logout()).toEqual({ revoked: false });
    expect(existsSync(context.sessionFile)).toBe(false);
    expect(context.auth.connection().kind).toBe("signed_out");
  });

  it("换账号：新登录进行中旧登录照常可用；新登录成功才替换并撤销旧的；失败或取消保留旧的", async () => {
    const context = await setup();
    await signIn(context);
    const old = session(context);
    context.fake.devicePolls = [{ status: 400, json: { error: "access_denied" } }];
    context.fake.userName = "Other";
    context.fake.openId = "ou_other";
    expect(await signIn(context)).toMatchObject({ status: "failed", error: "denied" });
    expect(session(context)["refreshToken"]).toBe(old["refreshToken"]);
    expect(context.auth.connection()).toMatchObject({ kind: "signed_in", user: { name: "Sue" } });

    context.fake.devicePolls = [{ status: 400, json: { error: "authorization_pending" } }];
    await putApp(context, {}); // 保存同一个应用会取消进行中的登录，这里只是确保没有残留
    const started = await context.auth.startLogin({});
    expect(context.auth.connection()).toMatchObject({ kind: "signed_in", pendingLogin: { loginId: started.loginId } });
    expect(await context.auth.accessToken()).toBe(old["accessToken"]);
    const done = await waitFor(() => context.auth.loginStatus(started.loginId), (status) => status.status !== "pending");
    expect(done).toMatchObject({ status: "succeeded", user: { name: "Other" } });
    expect(context.auth.connection()).toMatchObject({ kind: "signed_in", user: { name: "Other" } });
    await waitFor(() => context.fake.revoked, (revoked) => revoked.includes(String(old["refreshToken"])));
  });

  it("同一账号重新登录（如管理员开通权限后）：替换为新的令牌，但不撤销旧的（避免 Lark 按账号作废整份授权）", async () => {
    const context = await setup();
    await signIn(context);
    const old = session(context);
    context.fake.scope = "offline_access bitable:app docx:document:readonly wiki:wiki:readonly docs:document.comment:read docs:document.comment:create contact:user.basic_profile:readonly";
    expect(await signIn(context)).toMatchObject({ status: "succeeded", user: { openId: "ou_0123456789" } });
    expect(session(context)["refreshToken"]).not.toBe(old["refreshToken"]);
    expect(context.auth.connection().missingScopes).toEqual([]);
    await sleep(50);
    expect(context.fake.revoked).toEqual([]);
  });

  it("没有 refresh token（没授予「保持登录」）：access token 用到过期为止，之后需要重新登录；缺「保持登录」照实列出", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 120;
    context.fake.on("POST /oauth/v3/token", () => {
      const pair = context.fake.issue();
      return { json: { code: 0, access_token: pair.access_token, expires_in: 120, scope: "bitable:app" } };
    });
    expect(await signIn(context)).toMatchObject({ status: "succeeded" });
    const token = String(session(context)["accessToken"]);
    expect(context.auth.connection().missingScopes).toContain("offline_access");
    // 剩不到 5 分钟也照用，不去续（续不了）
    expect(await context.auth.accessToken()).toBe(token);
    expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(0);
    context.advance(3 * 60_000);
    // 原因照实说：没拿到「保持登录」、约 2 小时就过期（不是「太久没用」，X7 复核 L2）。
    await expect(context.auth.accessToken()).rejects.toMatchObject({ kind: "needs_relogin", reason: "no_offline_access" });
    expect(context.auth.connection()).toMatchObject({ kind: "needs_relogin", reason: "no_offline_access" });
  });

  it("换账号时新账号登录因应用问题失败（如不在可用范围）、之后退出：是「未登录」，不是「应用有问题」（X7 复核 L2）", async () => {
    const context = await setup();
    await signIn(context);
    context.fake.devicePolls = [{ status: 400, json: { code: 20010, error: "unauthorized_client", error_description: "user not in availability" } }];
    expect(await signIn(context)).toMatchObject({ status: "failed", error: "app_error", appErrorReason: "not_available" });
    // 旧登录照常可用。
    expect(context.auth.connection()).toMatchObject({ kind: "signed_in" });
    await context.auth.logout();
    expect(context.auth.connection()).toMatchObject({ kind: "signed_out", reason: null });
  });

  it("新登录成功、退出时通知（本机按 Lark 身份缓存的看板与工具缓存据此丢掉，X7 复核 M3）", async () => {
    let changed = 0;
    const context = await setup({ onSessionChanged: () => (changed += 1) });
    await signIn(context);
    expect(changed).toBe(1);
    context.fake.devicePolls = [{ status: 400, json: { error: "access_denied" } }];
    expect(await signIn(context)).toMatchObject({ status: "failed", error: "denied" });
    expect(changed).toBe(1);
    await context.auth.logout();
    expect(changed).toBe(2);
  });

  it("换账号成功时旧登录正在续期：续期结果作废，拿到的新 refresh token 被撤销；调用方拿到新账号的令牌", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    await signIn(context);
    context.fake.accessExpiresIn = 7_200;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let rotated = "";
    context.fake.on("POST /oauth/v3/token", async (request) => {
      if (request.fields["grant_type"] === "refresh_token") {
        await gate;
        context.fake.liveRefresh.delete(request.fields["refresh_token"]!);
        const pair = context.fake.issue();
        rotated = pair.refresh_token;
        return { json: { code: 0, ...pair } };
      }
      return { json: { code: 0, ...context.fake.issue() } };
    });
    const pending = context.auth.accessToken();
    await sleep(20);
    context.fake.openId = "ou_other";
    expect((await signIn(context)).status).toBe("succeeded");
    const newLogin = session(context);
    release();
    expect(await pending).toBe(newLogin["accessToken"]);
    await waitFor(() => context.fake.revoked, (revoked) => revoked.includes(rotated));
    expect(session(context)["refreshToken"]).toBe(newLogin["refreshToken"]);
    expect(context.logs.some((line) => line["event"] === "suduo.lark.discarded_token_revoked")).toBe(true);
  });

  it("退出时取消进行中的登录；之后才回来的登录结果被丢弃并撤销", async () => {
    const context = await setup();
    await signIn(context);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let issued = "";
    context.fake.on("POST /oauth/v3/token", async () => {
      await gate;
      const pair = context.fake.issue();
      issued = pair.refresh_token;
      return { json: { code: 0, ...pair } };
    });
    const started = await context.auth.startLogin({});
    // 第 1 次是先前登录的轮询；等这次登录的轮询发出去、正卡在 Lark 那边
    await waitFor(() => context.fake.count("POST /oauth/v3/token"), (count) => count === 2);
    await context.auth.logout();
    expect(context.auth.loginStatus(started.loginId).status).toBe("cancelled");
    release();
    await waitFor(() => context.fake.revoked, (revoked) => revoked.includes(issued));
    expect(existsSync(context.sessionFile)).toBe(false);
  });

  it("只改 App Secret：保留登录；改 App ID 或站点：先用旧设置退出（撤销）再保存；任何保存都取消进行中的登录", async () => {
    const context = await setup();
    await signIn(context);
    const old = session(context);
    await putApp(context, { appSecret: "rotated-secret-value" });
    expect(context.auth.connection().kind).toBe("signed_in");
    expect(session(context)["refreshToken"]).toBe(old["refreshToken"]);

    context.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { error: "authorization_pending" } }));
    const started = await context.auth.startLogin({});
    await putApp(context, { appSecret: "" });
    expect(context.auth.loginStatus(started.loginId).status).toBe("cancelled");
    expect(context.auth.connection().kind).toBe("signed_in");

    await putApp(context, { appId: "cli_other_app_9999", appSecret: "" });
    expect(context.auth.connection()).toMatchObject({ kind: "signed_out", app: { appId: "cli_other_app_9999" } });
    expect(existsSync(context.sessionFile)).toBe(false);
    expect(context.fake.revoked).toContain(old["refreshToken"]);
    const revoke = context.fake.requests.find((item) => item.path === "/oauth/v1/revoke")!;
    expect(revoke.fields["client_id"]).toBe(FAKE_APP_ID);
    expect(revoke.fields["client_secret"]).toBe("rotated-secret-value");
  });

  it("改站点也算换应用：退出", async () => {
    const context = await setup();
    await signIn(context);
    await putApp(context, { site: "feishu", appSecret: "" });
    expect(context.auth.connection()).toMatchObject({ kind: "signed_out", app: { site: "feishu", consoleUrl: `https://open.feishu.cn/app/${FAKE_APP_ID}` } });
  });

  it("删除应用设置：一并退出，站点、App ID、App Secret 都删掉", async () => {
    const context = await setup();
    await signIn(context);
    expect(await context.auth.deleteApp()).toEqual({ revoked: true });
    expect(context.auth.connection()).toMatchObject({ kind: "no_app", app: null });
    expect(context.settings.larkApp()).toBeNull();
    expect(context.secrets.get(LARK_APP_SECRET_REF)).toBeNull();
    expect(existsSync(context.sessionFile)).toBe(false);
  });

  it("登录会话属于别的应用（另一个进程换过应用）：不当作已登录", async () => {
    const context = await setup();
    await signIn(context);
    writeFileSync(context.sessionFile, JSON.stringify({ ...session(context), appId: "cli_someone_else" }));
    expect(context.auth.connection().kind).toBe("signed_out");
  });
});

describe("主动续期（K17）", () => {
  it("启动时 refresh token 剩不到 48 小时就续；还长就不动", async () => {
    const context = await setup();
    context.fake.refreshExpiresIn = 24 * 3_600;
    await signIn(context);
    context.fake.refreshExpiresIn = 7 * 24 * 3_600;
    const restarted = await setup({}, { dir: context.dir, fake: context.fake });
    restarted.auth.start();
    await waitFor(() => context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token").length, (count) => count === 1);
    await restarted.auth.dispose();
    const again = await setup({}, { dir: context.dir, fake: context.fake });
    again.auth.start();
    await sleep(60);
    await again.auth.dispose();
    expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(1);
  });

  it("定时器明显迟到（电脑刚从睡眠唤醒）时马上检查，不等 6 小时", async () => {
    const context = await setup({ tickMs: 20 });
    context.fake.refreshExpiresIn = 48 * 3_600 + 30 * 60;
    await signIn(context);
    context.auth.start();
    await sleep(80);
    expect(context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(0);
    // 睡了 1 小时：定时器迟到 → 检查 → refresh token 只剩 47.5 小时 → 续期
    context.advance(3_600_000);
    await waitFor(() => context.fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token").length, (count) => count === 1);
  });

  it("没拿到账号信息时登录照样成功，之后补取", async () => {
    const context = await setup();
    let fail = true;
    const original = context.fake;
    original.on("GET /open-apis/authen/v1/user_info", () => (fail ? { status: 500, raw: "oops" } : { json: { code: 0, data: { name: "Late", open_id: "ou_late", tenant_key: "t" } } }));
    expect(await signIn(context)).toMatchObject({ status: "succeeded", user: null });
    fail = false;
    await context.auth.proactiveCheck();
    expect(context.auth.connection()).toMatchObject({ kind: "signed_in", user: { name: "Late", openId: "ou_late" } });
  });
});

describe("脱敏（K16）", () => {
  it("redactSecrets：按值遮，再按形状兜底（Basic / Bearer、表单与 JSON 的敏感字段、u- / ur- 令牌）", () => {
    const text = `Authorization: Basic Y2xpOnNlY3JldA== and Bearer u-abcdefghijklmnopqrstuv client_secret=${FAKE_APP_SECRET}&device_code=dc123 {"refresh_token":"ur-zzzzzzzzzzzzzzzzzzzz","access_token":"x"} plain ${FAKE_APP_SECRET}`;
    const redacted = redactSecrets(text, [FAKE_APP_SECRET]);
    for (const secret of [FAKE_APP_SECRET, "Y2xpOnNlY3JldA==", "u-abcdefghijklmnopqrstuv", "dc123", "ur-zzzzzzzzzzzzzzzzzzzz"]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("[redacted]");
  });

  it("整个登录、续期、退出过程的日志与错误里没有 Secret、令牌、授权码", async () => {
    const context = await setup();
    context.fake.accessExpiresIn = 60;
    context.fake.devicePolls = [{ destroy: true }, { status: 400, json: { error: "authorization_pending" } }];
    await signIn(context);
    const stored = session(context);
    await context.auth.accessToken();
    const rotated = session(context);
    context.fake.on("POST /oauth/v3/token", (request) => ({ status: 400, json: { code: 99999, error_description: `echo ${request.fields["refresh_token"] ?? ""} ${FAKE_APP_SECRET}` } }));
    context.advance(10 * 60_000);
    const error = (await context.auth.accessToken().catch((cause: unknown) => cause)) as LarkApiError;
    expect(error.kind).toBe("other");
    await context.auth.logout();
    const text = everything(context) + error.message;
    for (const secret of [FAKE_APP_SECRET, FAKE_DEVICE_CODE, String(stored["accessToken"]), String(stored["refreshToken"]), String(rotated["refreshToken"])]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("本机接口 /api/v1/lark/*", () => {
  class IdleRuntime implements AgentRuntime {
    readonly runtimeId = "codex-local";
    readonly runtimeKind = "codex";
    async startThread(): Promise<StartThreadResult> {
      throw new Error("unused");
    }
    async startTurn(): Promise<StartTurnResult> {
      throw new Error("unused");
    }
    async approve() {
      return { acknowledged: true };
    }
    async interrupt() {}
    async *subscribe() {}
  }

  const HOST = "127.0.0.1:8787";
  const ORIGIN = "http://127.0.0.1:8787";

  it("连接状态、保存应用、登录 / 查进度 / 取消、退出、删除应用；写请求要同源", async () => {
    const lark = await setup();
    lark.fake.on("POST /oauth/v3/token", () => ({ status: 400, json: { error: "authorization_pending" } }));
    const http = createMinimalHttpContext(new IdleRuntime(), { lark: lark.auth });
    try {
      const write = (method: "PUT" | "POST" | "DELETE", url: string, payload?: unknown, origin = ORIGIN) =>
        http.server.inject({ method, url, headers: { host: HOST, origin }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
      const initial = await http.server.inject({ method: "GET", url: "/api/v1/lark/connection", headers: { host: HOST } });
      expect(initial.statusCode).toBe(200);
      expect(initial.headers["cache-control"]).toBe("no-store");
      expect(initial.json()).toMatchObject({ kind: "no_app" });

      expect((await write("POST", "/api/v1/lark/login", {})).json()).toMatchObject({ error: { code: "LARK_NOT_CONFIGURED" } });
      expect((await write("PUT", "/api/v1/lark/app", { site: "nope", appId: "x" })).statusCode).toBe(400);
      expect((await write("PUT", "/api/v1/lark/app", { site: "lark", appId: FAKE_APP_ID, appSecret: FAKE_APP_SECRET }, "http://evil.test")).statusCode).toBe(403);
      const saved = await write("PUT", "/api/v1/lark/app", { site: "lark", appId: FAKE_APP_ID, appSecret: FAKE_APP_SECRET });
      expect(saved.statusCode).toBe(200);
      expect(saved.body).not.toContain(FAKE_APP_SECRET);
      expect(saved.json()).toMatchObject({ kind: "signed_out" });

      const started = await write("POST", "/api/v1/lark/login", {});
      expect(started.statusCode).toBe(200);
      const login = started.json() as { loginId: string; verificationUri: string };
      expect(login.verificationUri).toBe(FAKE_VERIFICATION_URI);
      expect((await write("POST", "/api/v1/lark/login")).json()).toMatchObject({ loginId: login.loginId });
      const status = await http.server.inject({ method: "GET", url: `/api/v1/lark/login/${login.loginId}`, headers: { host: HOST } });
      expect(status.json()).toMatchObject({ status: "pending" });
      expect((await write("POST", `/api/v1/lark/login/${login.loginId}/cancel`, {})).json()).toMatchObject({ status: "cancelled" });
      expect((await http.server.inject({ method: "GET", url: "/api/v1/lark/login/unknown", headers: { host: HOST } })).statusCode).toBe(404);

      expect((await write("POST", "/api/v1/lark/logout", {})).json()).toEqual({ revoked: true });
      expect((await write("DELETE", "/api/v1/lark/app")).json()).toEqual({ revoked: true });
      expect((await http.server.inject({ method: "GET", url: "/api/v1/lark/connection", headers: { host: HOST } })).json()).toMatchObject({ kind: "no_app" });
    } finally {
      await http.close();
    }
  });
});
