import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { RemoteDeviceService } from "../src/application/remote-access/remote-devices.js";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import { LoopbackGuard } from "../src/infrastructure/http/loopback-guard.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 添加到主屏幕静态文件放行、媒体类型、sw.js 缓存头与匿名可达（手机端适配 §2.9）。 */

const contexts: Array<{ close(): Promise<void> }> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = {
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-1" },
      role: "primary" as const,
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

describe("PWA 静态文件放行（manifest / sw.js / icons / apple-touch-icon）", () => {
  it("匿名可取（无需口令或远程设备凭据），媒体类型与缓存头正确，其余路由照旧回 index.html", async () => {
    const auth = new LocalAuth({ key: "pwa-test-key-0123456789" });
    const context = createMinimalHttpContext(new IdleRuntime(), {
      localAuth: auth,
    });
    contexts.push(context);

    const webRoot = context.projectRoot;
    mkdirSync(join(webRoot, "icons"), { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    writeFileSync(join(webRoot, "manifest.webmanifest"), JSON.stringify({ name: "速舵 SuDuo", start_url: "/my" }));
    writeFileSync(join(webRoot, "sw.js"), "// placeholder\n");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(webRoot, "icons", "icon-192.png"), pngBytes);
    writeFileSync(join(webRoot, "icons", "icon-512.png"), pngBytes);
    writeFileSync(join(webRoot, "apple-touch-icon.png"), pngBytes);

    const headers = { host: "127.0.0.1:8787" };

    // manifest.webmanifest
    const manifest = await context.server.inject({ method: "GET", url: "/manifest.webmanifest", headers });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");
    expect(manifest.json<{ start_url: string }>().start_url).toBe("/my");

    // sw.js 带 Cache-Control: no-cache
    const sw = await context.server.inject({ method: "GET", url: "/sw.js", headers });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["content-type"]).toContain("text/javascript");
    expect(sw.headers["cache-control"]).toBe("no-cache");

    // icons/* 与 apple-touch-icon.png
    const icon192 = await context.server.inject({ method: "GET", url: "/icons/icon-192.png", headers });
    expect(icon192.statusCode).toBe(200);
    expect(icon192.headers["content-type"]).toContain("image/png");
    expect(icon192.rawPayload.equals(pngBytes)).toBe(true);

    const appleIcon = await context.server.inject({ method: "GET", url: "/apple-touch-icon.png", headers });
    expect(appleIcon.statusCode).toBe(200);
    expect(appleIcon.headers["content-type"]).toContain("image/png");

    // 其他前端路由仍回 index.html
    for (const route of ["/my", "/search", "/settings", "/sessions/abc"]) {
      const html = await context.server.inject({ method: "GET", url: route, headers });
      expect(html.statusCode).toBe(200);
      expect(html.headers["content-type"]).toContain("text/html");
      expect(html.body).toContain("<title>SuDuo</title>");
    }

    // /api 路由在没有口令时依然返回 401
    const apiResp = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers });
    expect(apiResp.statusCode).toBe(401);
  });

  it("远程访问未配对时 manifest / sw.js / icons 同样匿名可取（能添加到主屏幕）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-pwa-remote-"));
    dirs.push(dir);
    const guard = new LoopbackGuard({ remoteHost: () => "su.suduo.dev" });
    const remoteDevices = new RemoteDeviceService({ filePath: join(dir, "remote-devices.json") });
    const context = createMinimalHttpContext(new IdleRuntime(), {
      localAuth: new LocalAuth({ key: "pwa-remote-key-0123456789" }),
      requestGuard: guard,
      remoteDevices,
    });
    contexts.push(context);

    const webRoot = context.projectRoot;
    mkdirSync(join(webRoot, "icons"), { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    writeFileSync(join(webRoot, "manifest.webmanifest"), JSON.stringify({ name: "速舵 SuDuo" }));
    writeFileSync(join(webRoot, "sw.js"), "// sw\n");
    writeFileSync(join(webRoot, "icons", "icon-512.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const remoteHeaders = { host: "su.suduo.dev", "cf-connecting-ip": "203.0.113.10" };
    const manifest = await context.server.inject({ method: "GET", url: "/manifest.webmanifest", headers: remoteHeaders });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");

    const sw = await context.server.inject({ method: "GET", url: "/sw.js", headers: remoteHeaders });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["cache-control"]).toBe("no-cache");

    const icon = await context.server.inject({ method: "GET", url: "/icons/icon-512.png", headers: remoteHeaders });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers["content-type"]).toContain("image/png");

    // 远程未配对调 /api 仍需配对
    const apiResp = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: remoteHeaders });
    expect(apiResp.statusCode).toBe(401);
  });
});
