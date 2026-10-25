import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, ApproveResult, RuntimeEventDraft, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { RequirementsV2Service } from "../src/application/requirements-v2-service.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * 本机 `/api/v2/projects/:id/members` 四个代理（项目成员与角色 4.1，技术设计 4.4）：
 * 名单、加人（新加入 201 / 已是成员改角色 200）、改角色、移除或退出（204）一比一转发；请求体先查形状；
 * 云端的 403 / 409 照错误码映射成本机说明；较早的云端没有这个接口时回 404 并标 `remoteRouteMissing`。
 */

const BASE_URL = "https://requirements.test";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const LIN = "33333333-3333-4333-8333-333333333333";
const WRITE_HEADERS = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };

const temporaryPaths: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

const member = (userId: string, displayName: string, role: "admin" | "member") => ({
  userId,
  loginName: displayName.toLowerCase(),
  displayName,
  role,
  addedBy: null,
  addedAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
});

function setup(options: { legacyCloud?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "suduo-members-routes-"));
  temporaryPaths.push(directory);
  const settings = new RequirementsSettingsStore(directory, BASE_URL);
  const credentials = new RequirementsCredentialStore(directory);
  credentials.save({
    baseUrl: BASE_URL,
    accessToken: "token-1",
    expiresAt: new Date(Date.now() + 8 * 60 * 60_000).toISOString(),
    user: { id: ME, displayName: "阿明", loginName: "aming", createdAt: "2026-09-01T00:00:00.000Z" },
  });
  const requests: Array<{ method: string; path: string; body: unknown; authorization: string | null }> = [];
  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  const remote = new RequirementsRemoteClient(settings, credentials, async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    requests.push({ method, path: url.pathname, body, authorization: new Headers(init?.headers).get("authorization") });
    if (options.legacyCloud === true) {
      // 较早的云端：没有这个路由，Fastify 默认的 404 正文（不是我们的错误格式）。
      return json(404, { message: `Route ${method}:${url.pathname} not found`, error: "Not Found", statusCode: 404 });
    }
    if (url.pathname === "/v2/projects" && method === "GET") return json(200, { items: [{ id: PROJECT.toUpperCase(), name: "商城" }], nextCursor: null });
    const members = `/v2/projects/${PROJECT}/members`;
    if (url.pathname === members && method === "GET") return json(200, { items: [member(ME, "阿明", "admin"), member(LIN, "小林", "member")] });
    if (url.pathname === members && method === "POST") {
      const input = body as { userId: string; role: "admin" | "member" };
      return json(input.userId === LIN ? 200 : 201, member(input.userId, "新人", input.role));
    }
    if (url.pathname === `${members}/${LIN}` && method === "PATCH") return json(200, member(LIN, "小林", (body as { role: "admin" }).role));
    if (url.pathname === `${members}/${ME}` && method === "PATCH") {
      return json(409, { error: { code: "PROJECT_LAST_ADMIN", message: "A project needs at least one admin", requestId: "r" } });
    }
    if (url.pathname === `${members}/${LIN}` && method === "DELETE") return new Response(null, { status: 204 });
    if (url.pathname === `${members}/${ME}` && method === "DELETE") {
      return json(409, { error: { code: "PROJECT_LAST_ADMIN", message: "A project needs at least one admin", requestId: "r" } });
    }
    if (url.pathname.startsWith("/v2/projects/44444444-4444-4444-8444-444444444444/")) {
      // 成员做管理类操作；非成员访问一律「不存在」。
      if (method === "GET") return json(404, { error: { code: "NOT_FOUND", message: "project not found", requestId: "r" } });
      return json(403, { error: { code: "PROJECT_ADMIN_REQUIRED", message: "Project admin required", requestId: "r" } });
    }
    return json(404, { error: { code: "NOT_FOUND", message: "nope", requestId: "r" } });
  });
  const service = new RequirementsV2Service(settings, credentials, remote, null as never, null as never, null as never, null as never, null as never);
  const context = createMinimalHttpContext(new IdleRuntime(), { requirementsV2: service });
  closers.push(() => context.close());
  return { context, requests, remote };
}

describe("项目成员代理（本机 /api/v2/projects/:id/members）", () => {
  it("名单原样转发、带登录凭证", async () => {
    const { context, requests } = setup();
    const response = await context.server.inject({ method: "GET", url: `/api/v2/projects/${PROJECT}/members` });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ items: Array<{ displayName: string; role: string }> }>().items.map((item) => [item.displayName, item.role])).toEqual([
      ["阿明", "admin"],
      ["小林", "member"],
    ]);
    expect(requests[0]).toMatchObject({ method: "GET", path: `/v2/projects/${PROJECT}/members`, authorization: "Bearer token-1" });
  });

  it("加人：新加入 201、已是成员按改角色 200；请求体只带 userId 与 role", async () => {
    const { context, requests } = setup();
    const added = await context.server.inject({
      method: "POST",
      url: `/api/v2/projects/${PROJECT}/members`,
      headers: WRITE_HEADERS,
      payload: { userId: "55555555-5555-4555-8555-555555555555", role: "member", extra: "dropped" },
    });
    expect(added.statusCode).toBe(201);
    expect(requests.at(-1)?.body).toEqual({ userId: "55555555-5555-4555-8555-555555555555", role: "member" });
    const merged = await context.server.inject({ method: "POST", url: `/api/v2/projects/${PROJECT}/members`, headers: WRITE_HEADERS, payload: { userId: LIN, role: "admin" } });
    expect(merged.statusCode).toBe(200);
    expect(merged.json()).toMatchObject({ userId: LIN, role: "admin" });
  });

  it("请求体不对 400，不发给云端", async () => {
    const { context, requests } = setup();
    for (const payload of [{ userId: LIN, role: "owner" }, { role: "member" }, { userId: "", role: "member" }]) {
      const response = await context.server.inject({ method: "POST", url: `/api/v2/projects/${PROJECT}/members`, headers: WRITE_HEADERS, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    const patch = await context.server.inject({ method: "PATCH", url: `/api/v2/projects/${PROJECT}/members/${LIN}`, headers: WRITE_HEADERS, payload: { role: "guest" } });
    expect(patch.statusCode).toBe(400);
    expect(requests).toEqual([]);
  });

  it("改角色、移除（204）；最后一位管理员 409 带本机说明（中英）", async () => {
    const { context } = setup();
    const promoted = await context.server.inject({ method: "PATCH", url: `/api/v2/projects/${PROJECT}/members/${LIN}`, headers: WRITE_HEADERS, payload: { role: "admin" } });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json()).toMatchObject({ role: "admin" });
    const removed = await context.server.inject({ method: "DELETE", url: `/api/v2/projects/${PROJECT}/members/${LIN}`, headers: WRITE_HEADERS });
    expect(removed.statusCode).toBe(204);
    expect(removed.body).toBe("");
    const last = await context.server.inject({ method: "DELETE", url: `/api/v2/projects/${PROJECT}/members/${ME}`, headers: WRITE_HEADERS });
    expect(last.statusCode).toBe(409);
    expect(last.json()).toMatchObject({ error: { code: "PROJECT_LAST_ADMIN", message: "项目至少要有一位管理员，请先指定另一位管理员" } });
    const lastEn = await context.server.inject({
      method: "PATCH",
      url: `/api/v2/projects/${PROJECT}/members/${ME}`,
      headers: { ...WRITE_HEADERS, "x-suduo-locale": "en" },
      payload: { role: "member" },
    });
    expect(lastEn.json()).toMatchObject({ error: { code: "PROJECT_LAST_ADMIN", message: "A project needs at least one admin. Make someone else an admin first" } });
  });

  it("成员做管理类操作 403「只有项目管理员可以这样做」；非成员读名单 404（不暴露项目在不在）", async () => {
    const { context } = setup();
    const other = "44444444-4444-4444-8444-444444444444";
    const forbidden = await context.server.inject({ method: "POST", url: `/api/v2/projects/${other}/members`, headers: WRITE_HEADERS, payload: { userId: LIN, role: "member" } });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({ error: { code: "PROJECT_ADMIN_REQUIRED", message: "只有项目管理员可以这样做" } });
    const hidden = await context.server.inject({ method: "GET", url: `/api/v2/projects/${other}/members` });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json<{ error: { details?: unknown } }>().error.details).toBeUndefined();
  });

  it("较早的云端没有成员接口：404 并标 remoteRouteMissing（界面据此提示升级云端）", async () => {
    const { context } = setup({ legacyCloud: true });
    const response = await context.server.inject({ method: "GET", url: `/api/v2/projects/${PROJECT}/members` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND", details: { remoteRouteMissing: true } } });
  });
});

describe("最近读到的项目名（会话工具「你已不在项目 X 里」用）", () => {
  it("列项目时记下名字（按 id 不分大小写）；没读到过为 null", async () => {
    const { context, remote } = setup();
    expect(remote.knownProjectName(PROJECT)).toBeNull();
    expect((await context.server.inject({ method: "GET", url: "/api/v2/projects" })).statusCode).toBe(200);
    expect(remote.knownProjectName(PROJECT)).toBe("商城");
  });
});
