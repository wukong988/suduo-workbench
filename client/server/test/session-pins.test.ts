import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CodexTransportFactory } from "@suduo/client-contracts";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionPinRepository } from "../src/infrastructure/db/repositories/session-pin-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { localAuthHeader } from "./helpers/local-auth.js";

/** 会话列表的置顶（会话列表按来源分组与置顶，迁移 030）。 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("置顶仓储", () => {
  it("后置顶的在前；重复置顶保持原来的时间；取消没置顶的不报错", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      runMigrations(database);
      const pins = new SessionPinRepository(database);
      expect(pins.pin("session", "s1", 1_000)).toEqual({ kind: "session", targetId: "s1", pinnedAt: 1_000 });
      pins.pin("requirement", "r1", 2_000);
      pins.pin("external_item", "x1", 3_000);
      expect(pins.pin("session", "s1", 9_000).pinnedAt).toBe(1_000);
      expect(pins.list().map((pin) => `${pin.kind}:${pin.targetId}`)).toEqual(["external_item:x1", "requirement:r1", "session:s1"]);
      pins.unpin("requirement", "r1");
      pins.unpin("requirement", "never");
      expect(pins.list().map((pin) => pin.targetId)).toEqual(["x1", "s1"]);
    } finally {
      database.close();
    }
  });
});

describe("置顶接口（HTTP，经 createSuDuoApplication 装配）", () => {
  it("置顶 / 取消 / 参数非法 400；普通会话归档、删除时自动取消，需求的置顶留着", async () => {
    const root = mkdtempSync(join(tmpdir(), "suduo-pins-"));
    dirs.push(root);
    const transport: CodexTransportFactory = {
      kind: "stdio",
      connect: async () => {
        throw new Error("Codex is not used in this test");
      },
    };
    const application = createSuDuoApplication({
      databasePath: join(root, "suduo.sqlite"),
      settingsFile: join(root, "settings.json"),
      secretsFile: join(root, "secrets", "access.json"),
      codexHome: join(root, "codex-home"),
      codexBin: join(root, "no-such-codex"),
      runtimeTransport: transport,
      webRoot: root,
      prewarmAgents: false,
    });
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", ...localAuthHeader(application) };
    let key = 0;
    const call = (method: "GET" | "PUT" | "DELETE" | "PATCH", url: string, body?: unknown) =>
      application.server.inject({
        method,
        url,
        headers: {
          ...headers,
          "idempotency-key": "pins-" + String(++key),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const listed = async () =>
      ((await call("GET", "/api/v1/session-pins")).json() as { items: Array<{ kind: string; targetId: string }> }).items.map(
        (pin) => `${pin.kind}:${pin.targetId}`,
      );
    try {
      const project = new ProjectRepository(application.database).create({ name: "电商后台", rootPath: root, rootPathKey: root });
      const sessions = new SessionRepository(application.database);
      const archived = sessions.create({ projectId: project.id, title: "发版检查清单", state: "active" });
      const removed = sessions.create({ projectId: project.id, title: "线上日志排查", state: "active" });

      expect(await listed()).toEqual([]);
      const pinned = await call("PUT", `/api/v1/session-pins/session/${archived.id}`);
      expect(pinned.statusCode).toBe(200);
      expect(pinned.json()).toMatchObject({ kind: "session", targetId: archived.id });
      expect((await call("PUT", `/api/v1/session-pins/session/${removed.id}`)).statusCode).toBe(200);
      expect((await call("PUT", "/api/v1/session-pins/requirement/req-12")).statusCode).toBe(200);
      expect((await call("PUT", "/api/v1/session-pins/external_item/item-3")).statusCode).toBe(200);
      expect((await call("DELETE", "/api/v1/session-pins/external_item/item-3")).statusCode).toBe(204);
      expect((await call("DELETE", "/api/v1/session-pins/external_item/item-3")).statusCode).toBe(204);
      for (const url of ["/api/v1/session-pins/room/abc", "/api/v1/session-pins/session/%20abc"]) {
        expect((await call("PUT", url)).statusCode, url).toBe(400);
      }
      expect(new Set(await listed())).toEqual(new Set([`session:${archived.id}`, `session:${removed.id}`, "requirement:req-12"]));

      expect((await call("PATCH", `/api/v1/sessions/${archived.id}`, { state: "archived" })).statusCode).toBe(200);
      expect((await call("DELETE", `/api/v1/sessions/${removed.id}`)).statusCode).toBeLessThan(300);
      // req-12 下没有会话：这里不碰它（只在它下面的会话归档或删除时才清）。
      expect(await listed()).toEqual(["requirement:req-12"]);

      // 需求下的会话：归档其中一个，需求的置顶留着；最后一个也归档 / 删除了，需求的置顶一起取消。Lark 行同理。
      const linkRequirement = (sessionId: string, requirementId: string) =>
        application.database
          .prepare(
            "INSERT INTO v2_requirement_session_refs (session_id, remote_project_id, remote_requirement_id, requirement_version, created_at) " +
              "VALUES (@sessionId, 'proj-1', @requirementId, 1, 1)",
          )
          .run({ sessionId, requirementId });
      const linkRow = (sessionId: string, itemId: string) =>
        application.database
          .prepare(
            "INSERT INTO v2_external_session_refs (session_id, remote_project_id, external_item_id, site, base_token, table_id, record_id, created_at) " +
              "VALUES (@sessionId, 'proj-1', @itemId, 'lark', 'bas1', 'tbl1', 'rec1', 1)",
          )
          .run({ sessionId, itemId });
      const dev = sessions.create({ projectId: project.id, title: "优惠券过期提醒", state: "active" });
      const review = sessions.create({ projectId: project.id, title: "优惠券过期提醒 · 评审", state: "active" });
      const lark = sessions.create({ projectId: project.id, title: "订单导出改异步", state: "active" });
      linkRequirement(dev.id, "req-12");
      linkRequirement(review.id, "req-12");
      linkRow(lark.id, "item-3");
      expect((await call("PUT", "/api/v1/session-pins/external_item/item-3")).statusCode).toBe(200);
      expect((await call("PATCH", `/api/v1/sessions/${dev.id}`, { state: "archived" })).statusCode).toBe(200);
      expect(new Set(await listed())).toEqual(new Set(["requirement:req-12", "external_item:item-3"]));
      expect((await call("DELETE", `/api/v1/sessions/${review.id}`)).statusCode).toBeLessThan(300);
      expect(await listed()).toEqual(["external_item:item-3"]);
      expect((await call("PATCH", `/api/v1/sessions/${lark.id}`, { state: "archived" })).statusCode).toBe(200);
      expect(await listed()).toEqual([]);
    } finally {
      await application.close();
    }
  });
});
