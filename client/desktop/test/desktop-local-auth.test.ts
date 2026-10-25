import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appPathOf, launchUrl, localAuthHeaders, readLocalApiKey } from "../src/main/local-auth.js";
import { runningSessionsAt, stopOrphan } from "../src/main/server-process.js";

/** 本机接口凭口令（ADR-0026）：外壳读口令文件，调接口带 Bearer，打开窗口与浏览器走一次性启动链接。 */

const temporary: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function dataDirWithKey(key: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-desktop-auth-"));
  temporary.push(dir);
  if (key !== null) {
    mkdirSync(join(dir, "secrets"));
    writeFileSync(join(dir, "secrets", "local-api.key"), key + "\n");
  }
  return dir;
}

async function fakeService(handler: (method: string, url: string, headers: IncomingHttpHeaders) => { status: number; body?: unknown }) {
  const seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((request, response) => {
    const entry = { method: request.method ?? "", url: request.url ?? "", headers: request.headers };
    seen.push(entry);
    const result = handler(entry.method, entry.url, entry.headers);
    response.writeHead(result.status, { "content-type": "application/json" });
    response.end(result.body === undefined ? "" : JSON.stringify(result.body));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${String(port)}/`, port, seen };
}

describe("外壳的本机口令", () => {
  it("读口令文件；没有时请求头为空（旧版本的服务不要口令）", () => {
    expect(readLocalApiKey(dataDirWithKey("abc"))).toBe("abc");
    expect(localAuthHeaders(dataDirWithKey("abc"))).toEqual({ Authorization: "Bearer abc" });
    expect(readLocalApiKey(dataDirWithKey(null))).toBeNull();
    expect(localAuthHeaders(dataDirWithKey(null))).toEqual({});
  });

  it("换启动码：带口令与 Origin，返回带码的启动链接；next 只带本站路径；换不到返回 null", async () => {
    const service = await fakeService((method, url, headers) =>
      method === "POST" && url === "/api/v1/local-auth/launch-codes" && headers.authorization === "Bearer k-1"
        ? { status: 200, body: { code: "code-1", expiresInMs: 60_000 } }
        : { status: 401, body: { error: { code: "LOCAL_AUTH_REQUIRED" } } },
    );
    const dataDir = dataDirWithKey("k-1");
    expect(await launchUrl(service.base, dataDir)).toBe(`${service.base}auth/launch?code=code-1`);
    expect(await launchUrl(service.base, dataDir, "/sessions/s-1")).toBe(`${service.base}auth/launch?code=code-1&next=%2Fsessions%2Fs-1`);
    expect(service.seen[0]!.headers.origin).toBe(service.base.replace(/\/$/, ""));
    expect(await launchUrl(service.base, dataDirWithKey("wrong"))).toBeNull();
    expect(await launchUrl(service.base, dataDirWithKey(null))).toBeNull();
    expect(appPathOf("http://127.0.0.1:8790/sessions/x?a=1#b")).toBe("/sessions/x?a=1#b");
    expect(appPathOf("not a url")).toBe("/");
  });

  it("查活动、停上次留下的服务都带口令", async () => {
    const service = await fakeService((method, url, headers) => {
      if (headers.authorization !== "Bearer k-2") return { status: 401 };
      if (url === "/api/v1/system/activity") return { status: 200, body: { runningSessions: 2 } };
      if (method === "POST" && url === "/api/v1/admin/shutdown") return { status: 202, body: { stopping: true } };
      return { status: 404 };
    });
    const headers = localAuthHeaders(dataDirWithKey("k-2"));
    expect(await runningSessionsAt(service.base, headers)).toBe(2);
    expect(await runningSessionsAt(service.base)).toBe(0);
    await stopOrphan(service.port, 50, headers);
    const shutdown = service.seen.find((entry) => entry.url === "/api/v1/admin/shutdown");
    expect(shutdown?.headers.authorization).toBe("Bearer k-2");
    expect(shutdown?.headers.origin).toBe(`http://127.0.0.1:${String(service.port)}`);
  });
});
