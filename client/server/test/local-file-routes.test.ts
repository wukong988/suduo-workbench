import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { LocalFileService } from "../src/application/local-file-service.js";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import type { SystemOpenMode } from "../src/infrastructure/platform/system-open.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 会话回答里生成文件与项目外路径可点击：项目外路径的四个本机接口（口令、回环、响应头、状态码）。 */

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
const BEARER = { authorization: "Bearer test-key-0123456789" };

function setup() {
  const home = mkdtempSync(join(tmpdir(), "suduo-local-files-"));
  dirs.push(home);
  mkdirSync(join(home, "out"));
  writeFileSync(join(home, "out/a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(home, "out/b.pdf"), "%PDF-1.4");
  const opened: Array<[string, SystemOpenMode]> = [];
  const localFiles = new LocalFileService(
    () => home,
    async (path, mode) => {
      opened.push([path, mode]);
    },
  );
  const context = createMinimalHttpContext(new IdleRuntime(), {
    localAuth: new LocalAuth({ key: "test-key-0123456789" }),
    localFiles,
  });
  contexts.push(context);
  return { server: context.server, home, opened };
}

describe("项目外路径的本机接口", () => {
  it("没有口令一律 401；Host 不是本机 403", async () => {
    const { server } = setup();
    const exists = await server.inject({ method: "POST", url: "/api/v2/local/files/exists", headers: SAME_ORIGIN, payload: { paths: ["~/out/a.png"] } });
    expect(exists.statusCode).toBe(401);
    const raw = await server.inject({ method: "GET", url: "/api/v2/local/files/raw?path=~/out/a.png", headers: HOST });
    expect(raw.statusCode).toBe(401);
    const foreign = await server.inject({
      method: "GET",
      url: "/api/v2/local/files/content?path=~/out/a.png",
      headers: { host: "evil.example:8787", ...BEARER },
    });
    expect(foreign.statusCode).toBe(403);
  });

  it("存在确认：分出文件与目录；超过上限或写法不对报 400", async () => {
    const { server } = setup();
    const found = await server.inject({
      method: "POST",
      url: "/api/v2/local/files/exists",
      headers: { ...SAME_ORIGIN, ...BEARER },
      payload: { paths: ["~/out/a.png", "~/out", "~/nope", "relative/a.png"] },
    });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual({ files: ["~/out/a.png"], directories: ["~/out"] });
    const tooMany = await server.inject({
      method: "POST",
      url: "/api/v2/local/files/exists",
      headers: { ...SAME_ORIGIN, ...BEARER },
      payload: { paths: Array.from({ length: 201 }, (_, index) => `/tmp/${index}`) },
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it("预览与 raw：raw 不嗅探类型、单独打开时脚本不跑，PDF 只收紧资源加载；缺 path 报 400", async () => {
    const { server } = setup();
    const content = await server.inject({ method: "GET", url: "/api/v2/local/files/content?path=~/out/a.png", headers: { ...HOST, ...BEARER } });
    expect(content.statusCode).toBe(200);
    expect(content.json()).toMatchObject({ type: "image", mediaType: "image/png" });
    const image = await server.inject({ method: "GET", url: "/api/v2/local/files/raw?path=~/out/a.png", headers: { ...HOST, ...BEARER } });
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect(image.headers["x-content-type-options"]).toBe("nosniff");
    expect(image.headers["content-security-policy"]).toBe("sandbox");
    const pdf = await server.inject({ method: "GET", url: "/api/v2/local/files/raw?path=~/out/b.pdf", headers: { ...HOST, ...BEARER } });
    expect(pdf.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(pdf.headers["content-disposition"]).toBeUndefined();
    for (const url of ["/api/v2/local/files/content", "/api/v2/local/files/raw"]) {
      expect((await server.inject({ method: "GET", url, headers: { ...HOST, ...BEARER } })).statusCode).toBe(400);
    }
  });

  it("raw 与 content 同样拒绝网络挂载路径（/net、/Network、UNC），避免触发外部连接", async () => {
    const { server } = setup();
    for (const netPath of ["/net/example.com/share/a.txt", "/Network/Servers/host/a.png", "//server/share/a.png"]) {
      const encoded = encodeURIComponent(netPath);
      const rawRes = await server.inject({
        method: "GET",
        url: `/api/v2/local/files/raw?path=${encoded}`,
        headers: { ...HOST, ...BEARER },
      });
      expect(rawRes.statusCode).toBe(403);
      expect(rawRes.json()).toMatchObject({ error: { code: "LOCAL_PATH_PERMISSION_DENIED" } });

      const contentRes = await server.inject({
        method: "GET",
        url: `/api/v2/local/files/content?path=${encoded}`,
        headers: { ...HOST, ...BEARER },
      });
      expect(contentRes.statusCode).toBe(403);
      expect(contentRes.json()).toMatchObject({ error: { code: "LOCAL_PATH_PERMISSION_DENIED" } });
    }
  });

  it("raw 带 download=1 时回 attachment 响应头且正确编码中文文件名，不带时保持原样", async () => {
    const { server, home } = setup();
    writeFileSync(join(home, "out/设计稿 (终版).pdf"), "%PDF-1.4");
    const encodedPath = encodeURIComponent("~/out/设计稿 (终版).pdf");
    const inline = await server.inject({
      method: "GET",
      url: `/api/v2/local/files/raw?path=${encodedPath}`,
      headers: { ...HOST, ...BEARER },
    });
    expect(inline.statusCode).toBe(200);
    expect(inline.headers["content-disposition"]).toBeUndefined();

    const attachment = await server.inject({
      method: "GET",
      url: `/api/v2/local/files/raw?path=${encodedPath}&download=1`,
      headers: { ...HOST, ...BEARER },
    });
    expect(attachment.statusCode).toBe(200);
    expect(attachment.headers["content-disposition"]).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent("设计稿 (终版).pdf").replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    );
  });

  it("在文件管理器里显示：204；目录打开、文件定位；不存在 404", async () => {
    const { server, home, opened } = setup();
    for (const path of ["~/out", "~/out/a.png"]) {
      const response = await server.inject({ method: "POST", url: "/api/v2/local/files/reveal", headers: { ...SAME_ORIGIN, ...BEARER }, payload: { path } });
      expect(response.statusCode).toBe(204);
    }
    const real = realpathSync(home);
    expect(opened).toEqual([
      [join(real, "out"), "open"],
      [join(real, "out/a.png"), "reveal"],
    ]);
    const missing = await server.inject({
      method: "POST",
      url: "/api/v2/local/files/reveal",
      headers: { ...SAME_ORIGIN, ...BEARER },
      payload: { path: "~/nope" },
    });
    expect(missing.statusCode).toBe(404);
  });
});
