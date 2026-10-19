import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LarkAuth } from "../src/application/lark/lark-auth.js";
import { LocalSecretStore } from "../src/application/secrets/local-secret-store.js";
import { SettingsService } from "../src/application/settings-service.js";
import { classify, isTokenInvalid, LarkClient, type LarkTokenSource } from "../src/infrastructure/lark/lark-client.js";
import { LarkApiError } from "../src/infrastructure/lark/lark-errors.js";
import { chooseLarkProxy, LarkDispatchers } from "../src/infrastructure/lark/proxy-dispatcher.js";
import { FAKE_APP_ID, FAKE_APP_SECRET, FakeLark, fakeFetch } from "./helpers/fake-lark.js";

/** Lark 客户端基础（以本人令牌请求、令牌失效先恢复再试、错误归类）与代理 dispatcher 的选择（需求看板接入 Lark X2）。 */

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeLark(): Promise<FakeLark> {
  const fake = await new FakeLark().start();
  cleanups.push(() => fake.close());
  return fake;
}

function stubTokens(base: string, tokens: string[] = ["t-1"]): LarkTokenSource & { recover: ReturnType<typeof vi.fn> } {
  const queue = [...tokens];
  const recover = vi.fn(async () => queue.shift() ?? "t-last");
  return { accessToken: async () => "t-0", recoverAccessToken: recover, openBaseUrl: () => base, recover };
}

describe("LarkClient", () => {
  it("以本人令牌请求 {open}，回 {code: 0, data} 时交出 data；查询参数照拼", async () => {
    const fake = await fakeLark();
    let seen = "";
    fake.on("GET /open-apis/bitable/v1/apps/base/tables", (request) => {
      seen = `${String(request.headers.authorization)} ${request.path}`;
      return { json: { code: 0, msg: "success", data: { items: [1, 2] } } };
    });
    const client = new LarkClient({ tokens: stubTokens(fake.base), fetch: fetch });
    const data = await client.request<{ items: number[] }>({ method: "GET", path: "/open-apis/bitable/v1/apps/base/tables", query: { page_size: 100, skip: undefined } });
    expect(data).toEqual({ items: [1, 2] });
    expect(seen).toBe("Bearer t-0 /open-apis/bitable/v1/apps/base/tables");
    expect(fake.requests.at(-1)!.headers["content-type"]).toBeUndefined();
  });

  it("令牌失效（HTTP 401 或令牌失效错误码）：先恢复令牌再试一次；恢复后仍失效按原文说明（other），不再续", async () => {
    const fake = await fakeLark();
    let calls = 0;
    fake.on("POST /open-apis/x", (request) => {
      calls += 1;
      if (request.headers.authorization === "Bearer t-0") return { status: 200, json: { code: 99991677, msg: "Authentication token expired" } };
      return { json: { code: 0, data: { ok: true }, msg: "" } };
    });
    const tokens = stubTokens(fake.base, ["t-1"]);
    const client = new LarkClient({ tokens, fetch: fetch });
    expect(await client.request({ method: "POST", path: "/open-apis/x", body: { a: 1 } })).toEqual({ ok: true });
    expect(tokens.recover).toHaveBeenCalledWith("t-0");
    expect(calls).toBe(2);
    expect(fake.requests.at(-1)!.headers["content-type"]).toContain("application/json");

    fake.on("POST /open-apis/y", () => ({ status: 401, json: { code: 99991668, msg: "Invalid access token for authorization" } }));
    const error = (await client.request({ method: "POST", path: "/open-apis/y" }).catch((cause: unknown) => cause)) as LarkApiError;
    expect(error).toBeInstanceOf(LarkApiError);
    expect(error).toMatchObject({ kind: "other", code: 99991668, httpStatus: 401 });
    expect(tokens.recover).toHaveBeenCalledTimes(2);
  });

  it("错误归类：缺权限 / 没有表权限、不存在、限流（等一下重试一次）、5xx、连不上；令牌来源的错误原样抛出", async () => {
    const fake = await fakeLark();
    const sleep = vi.fn(async () => undefined);
    const client = new LarkClient({ tokens: stubTokens(fake.base), fetch: fetch, sleep });
    fake.on("GET /open-apis/perm", () => ({ status: 200, json: { code: 1254302, msg: "The role has no permissions" } }));
    fake.on("GET /open-apis/scope", () => ({ status: 400, json: { code: 99991679, msg: "Unauthorized. required one of these privileges under the user identity: [bitable:app]" } }));
    fake.on("GET /open-apis/forbidden", () => ({ status: 403, json: { code: 1, msg: "no" } }));
    fake.on("GET /open-apis/missing", () => ({ status: 200, json: { code: 1254043, msg: "RecordIdNotFound" } }));
    let limited = 0;
    fake.on("GET /open-apis/limited", () => (limited++ === 0 ? { status: 429, json: { code: 99991400, msg: "request trigger frequency limit" } } : { json: { code: 0, data: 7 } }));
    fake.on("GET /open-apis/broken", () => ({ status: 503, raw: "unavailable" }));
    fake.on("GET /open-apis/gone", () => ({ destroy: true }));
    const kind = async (path: string) => ((await client.request({ method: "GET", path }).catch((cause: unknown) => cause)) as LarkApiError).kind;
    expect(await kind("/open-apis/perm")).toBe("permission");
    expect(await kind("/open-apis/scope")).toBe("permission");
    expect(await kind("/open-apis/forbidden")).toBe("permission");
    expect(await kind("/open-apis/missing")).toBe("not_found");
    expect(await client.request({ method: "GET", path: "/open-apis/limited" })).toBe(7);
    expect(sleep).toHaveBeenCalledWith(1_000);
    expect(await kind("/open-apis/broken")).toBe("network");
    expect(await kind("/open-apis/gone")).toBe("network");

    const notLoggedIn = new LarkClient({
      tokens: {
        accessToken: async () => {
          throw new LarkApiError("not_logged_in", "x");
        },
        recoverAccessToken: async () => "",
        openBaseUrl: () => fake.base,
      },
      fetch: fetch,
    });
    await expect(notLoggedIn.request({ method: "GET", path: "/open-apis/perm" })).rejects.toMatchObject({ kind: "not_logged_in" });
    expect(isTokenInvalid({ status: 200, body: { code: 99991668 } })).toBe(true);
    expect(classify({ status: 200, body: { code: 0, data: {} } })).toBeNull();
    expect(classify({ status: 200, body: null })).toBe("other");
  });

  it("接上真的 LarkAuth：业务接口说令牌失效 → 续期一次 → 重试成功；登录状态不受影响", async () => {
    const fake = await fakeLark();
    const dir = mkdtempSync(join(tmpdir(), "suduo-lark-client-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const settings = new SettingsService(join(dir, "settings.json"));
    const auth = new LarkAuth({
      settings,
      secrets: new LocalSecretStore(join(dir, "secrets", "access.json"), Date.now, () => undefined),
      sessionFile: join(dir, "secrets", "lark-session.json"),
      fetch: fakeFetch(fake),
      endpoints: () => ({ open: fake.base, accounts: fake.base }),
      pollUnitMs: 5,
      log: () => undefined,
    });
    cleanups.push(() => auth.dispose());
    await auth.putApp({ site: "lark", appId: FAKE_APP_ID, appSecret: FAKE_APP_SECRET });
    const started = await auth.startLogin({});
    for (let index = 0; index < 200 && auth.loginStatus(started.loginId).status === "pending"; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(auth.connection().kind).toBe("signed_in");
    // Lark 那边提前作废了这个 access token（如管理员撤了授权后又恢复）
    fake.liveAccess.clear();
    const client = new LarkClient({ tokens: auth, fetch: fakeFetch(fake) });
    expect(await client.request({ method: "GET", path: "/open-apis/test/thing" })).toEqual({ ok: true });
    expect(fake.requests.filter((item) => item.fields["grant_type"] === "refresh_token")).toHaveLength(1);
    expect(auth.connection().kind).toBe("signed_in");
  });
});

describe("代理 dispatcher", () => {
  const empty = { httpProxy: "", httpsProxy: "", allProxy: "", noProxy: "" };

  it("https 目标依次看 HTTPS 代理、ALL_PROXY、HTTP 代理，取第一个 http / https 的；遵守不走代理的地址", () => {
    const target = new URL("https://open.larksuite.com/open-apis/x");
    expect(chooseLarkProxy(target, empty)).toEqual({ proxy: null, socksUnsupported: false });
    expect(chooseLarkProxy(target, { ...empty, httpsProxy: "http://127.0.0.1:7890" }).proxy?.toString()).toBe("http://127.0.0.1:7890/");
    expect(chooseLarkProxy(target, { ...empty, allProxy: "socks5://127.0.0.1:7891", httpProxy: "http://127.0.0.1:7890" }).proxy?.toString()).toBe("http://127.0.0.1:7890/");
    expect(chooseLarkProxy(target, { ...empty, httpsProxy: "https://proxy.corp:443" }).proxy?.host).toBe("proxy.corp");
    expect(chooseLarkProxy(target, { ...empty, httpsProxy: "http://127.0.0.1:7890", noProxy: ".larksuite.com" })).toEqual({ proxy: null, socksUnsupported: false });
    expect(chooseLarkProxy(new URL("http://plain.test/"), { ...empty, httpsProxy: "http://only-https:1" }).proxy).toBeNull();
  });

  it("只配了 SOCKS：不走代理，并标出来让设置页说明（一期不支持）", () => {
    const target = new URL("https://accounts.feishu.cn/oauth/v3/token");
    expect(chooseLarkProxy(target, { ...empty, allProxy: "socks5://127.0.0.1:7891" })).toEqual({ proxy: null, socksUnsupported: true });
    expect(chooseLarkProxy(target, { ...empty, httpsProxy: "socks5h://127.0.0.1:7891" })).toEqual({ proxy: null, socksUnsupported: true });
    const dispatchers = new LarkDispatchers(() => ({ ...empty, allProxy: "socks5://127.0.0.1:7891", noProxy: "example.invalid" }));
    expect(dispatchers.socksUnsupported("https://accounts.feishu.cn")).toBe(true);
  });

  it("undici fetch 按设置走 http 代理；不走代理的地址直连", async () => {
    const fake = await fakeLark();
    const seen: string[] = [];
    const proxy: Server = createServer((request, response) => {
      // 不走隧道时：代理收到绝对地址的请求，原样转发。
      seen.push(`forward ${String(request.url)}`);
      const target = new URL(String(request.url));
      const upstream = httpRequest({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: request.method, headers: request.headers }, (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      });
      request.pipe(upstream);
    });
    proxy.on("connect", (request, socket, head) => {
      seen.push(`connect ${String(request.url)}`);
      const [host, port] = String(request.url).split(":");
      const upstream = connect(Number(port), host, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => {
      proxy.closeAllConnections();
      proxy.close(() => resolve());
    }));
    const proxyUrl = `http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`;
    let settings = { ...empty, httpProxy: proxyUrl, noProxy: "example.invalid" };
    const dispatchers = new LarkDispatchers(() => settings);
    cleanups.push(() => dispatchers.close());
    const proxied = await dispatchers.fetch(`${fake.base}/open-apis/none`, { method: "GET", headers: {}, redirect: "error", signal: AbortSignal.timeout(5_000) });
    expect(proxied.status).toBe(404);
    expect(seen).toHaveLength(1);
    settings = { ...settings, noProxy: "127.0.0.1" };
    const direct = await dispatchers.fetch(`${fake.base}/open-apis/none`, { method: "GET", headers: {}, redirect: "error", signal: AbortSignal.timeout(5_000) });
    expect(direct.status).toBe(404);
    expect(seen).toHaveLength(1);
  });
});
