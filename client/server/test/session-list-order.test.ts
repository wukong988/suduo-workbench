import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CodexTransportFactory } from "@suduo/client-contracts";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { SessionListOrderRepository } from "../src/infrastructure/db/repositories/session-list-order-repository.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { localAuthHeader } from "./helpers/local-auth.js";

/** 会话列表的拖动排序（会话列表拖动排序，迁移 031）。 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("顺序仓储", () => {
  it("按项目分开记；整处重写（之前的项不留）；清一处或清整个项目", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      runMigrations(database);
      const order = new SessionListOrderRepository(database);
      expect(order.list("p1")).toEqual([]);
      expect(order.replace("p1", "groups", ["requirement:r1", "general", "external_item:x1"], 1_000)).toEqual({
        container: "groups",
        items: ["requirement:r1", "general", "external_item:x1"],
      });
      order.replace("p1", "group:general", ["session:b", "session:a"], 1_000);
      order.replace("p1", "pinned", ["session:c"], 1_000);
      order.replace("p2", "groups", ["general"], 1_000);
      // 整处重写：少了的项不留，顺序按这次的。
      order.replace("p1", "groups", ["external_item:x1", "requirement:r1"], 2_000);
      expect(order.list("p1")).toEqual([
        { container: "group:general", items: ["session:b", "session:a"] },
        { container: "groups", items: ["external_item:x1", "requirement:r1"] },
        { container: "pinned", items: ["session:c"] },
      ]);
      // 空 items 等于清掉这一处。
      order.replace("p1", "pinned", [], 3_000);
      expect(order.list("p1").map((entry) => entry.container)).toEqual(["group:general", "groups"]);
      order.clear("p1", "group:general");
      order.clear("p1", "group:never");
      expect(order.list("p1")).toEqual([{ container: "groups", items: ["external_item:x1", "requirement:r1"] }]);
      order.clear("p1");
      expect(order.list("p1")).toEqual([]);
      expect(order.list("p2")).toEqual([{ container: "groups", items: ["general"] }]);
    } finally {
      database.close();
    }
  });
});

describe("顺序接口（HTTP，经 createSuDuoApplication 装配）", () => {
  it("取 / 整处重写 / 清除；参数非法 400；以最后一次写为准、不比对版本", async () => {
    const root = mkdtempSync(join(tmpdir(), "suduo-order-"));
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
    const call = (method: "GET" | "PUT" | "DELETE", url: string, body?: unknown) =>
      application.server.inject({
        method,
        url,
        headers: {
          ...headers,
          "idempotency-key": "order-" + String(++key),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const listed = async (projectId: string) =>
      ((await call("GET", `/api/v1/session-list-order?projectId=${encodeURIComponent(projectId)}`)).json() as {
        items: Array<{ container: string; items: string[] }>;
      }).items;
    try {
      expect(await listed("p1")).toEqual([]);
      const put = await call("PUT", "/api/v1/session-list-order", {
        projectId: "p1",
        container: "groups",
        items: ["requirement:r1", "general", "external_item:x1"],
      });
      expect(put.statusCode).toBe(200);
      expect(put.json()).toEqual({ container: "groups", items: ["requirement:r1", "general", "external_item:x1"] });
      for (const body of [
        { projectId: "p1", container: "pinned", items: ["requirement:r1", "session:s1", "external_item:x1"] },
        { projectId: "p1", container: "group:general", items: ["session:s2", "session:s1"] },
        { projectId: "p1", container: "group:requirement:r1", items: ["session:s3"] },
        { projectId: "p1", container: "group:external_item:x1", items: ["session:s4"] },
        { projectId: "p2", container: "groups", items: ["general"] },
      ]) {
        expect((await call("PUT", "/api/v1/session-list-order", body)).statusCode, body.container).toBe(200);
      }
      // 两个窗口先后写同一处：不比对版本，以后写的为准。
      expect(
        (await call("PUT", "/api/v1/session-list-order", { projectId: "p1", container: "groups", items: ["general", "requirement:r1"] })).statusCode,
      ).toBe(200);
      expect(await listed("p1")).toEqual([
        { container: "group:external_item:x1", items: ["session:s4"] },
        { container: "group:general", items: ["session:s2", "session:s1"] },
        { container: "group:requirement:r1", items: ["session:s3"] },
        { container: "groups", items: ["general", "requirement:r1"] },
        { container: "pinned", items: ["requirement:r1", "session:s1", "external_item:x1"] },
      ]);

      const invalid: Array<[string, unknown]> = [
        ["没有 projectId", { container: "groups", items: [] }],
        ["projectId 为空", { projectId: "", container: "groups", items: [] }],
        ["projectId 前后有空白", { projectId: " p1", container: "groups", items: [] }],
        ["projectId 超长", { projectId: "p".repeat(201), container: "groups", items: [] }],
        ["处不认识", { projectId: "p1", container: "rooms", items: [] }],
        ["组键不认识", { projectId: "p1", container: "group:room:1", items: [] }],
        ["组键 id 为空", { projectId: "p1", container: "group:requirement:", items: [] }],
        ["处超长", { projectId: "p1", container: `group:requirement:${"r".repeat(300)}`, items: [] }],
        ["items 不是数组", { projectId: "p1", container: "groups", items: "general" }],
        ["items 有重复", { projectId: "p1", container: "groups", items: ["general", "general"] }],
        ["组这一层只认组键", { projectId: "p1", container: "groups", items: ["session:s1"] }],
        ["组里只认会话", { projectId: "p1", container: "group:general", items: ["requirement:r1"] }],
        ["置顶区不认组键 general", { projectId: "p1", container: "pinned", items: ["general"] }],
        ["项不是字符串", { projectId: "p1", container: "pinned", items: [1] }],
        ["项超长", { projectId: "p1", container: "group:general", items: [`session:${"s".repeat(300)}`] }],
        ["项太多", { projectId: "p1", container: "group:general", items: Array.from({ length: 5001 }, (_, index) => `session:${String(index)}`) }],
        ["请求体不是对象", ["p1"]],
      ];
      for (const [name, body] of invalid) {
        const response = await call("PUT", "/api/v1/session-list-order", body);
        expect(response.statusCode, name).toBe(400);
        expect(response.json(), name).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
      }
      // 一处 5000 项、每项接近 300 字（接口上限，请求体约 1.5MiB，超过 Fastify 默认的 1MiB）照样能写。
      const many = Array.from({ length: 5000 }, (_, index) => `session:${"x".repeat(280)}-${String(index)}`);
      expect(JSON.stringify({ projectId: "p3", container: "group:general", items: many }).length).toBeGreaterThan(1024 * 1024);
      expect((await call("PUT", "/api/v1/session-list-order", { projectId: "p3", container: "group:general", items: many })).statusCode).toBe(200);
      expect((await listed("p3"))[0]?.items).toEqual(many);
      expect((await call("GET", "/api/v1/session-list-order")).statusCode).toBe(400);
      expect((await call("DELETE", "/api/v1/session-list-order?projectId=p1&container=nope")).statusCode).toBe(400);

      expect((await call("DELETE", "/api/v1/session-list-order?projectId=p1&container=group%3Ageneral")).statusCode).toBe(204);
      expect((await call("DELETE", "/api/v1/session-list-order?projectId=p1&container=group%3Ageneral")).statusCode).toBe(204);
      expect((await listed("p1")).map((entry) => entry.container)).toEqual(["group:external_item:x1", "group:requirement:r1", "groups", "pinned"]);
      expect((await call("DELETE", "/api/v1/session-list-order?projectId=p1")).statusCode).toBe(204);
      expect(await listed("p1")).toEqual([]);
      expect(await listed("p2")).toEqual([{ container: "groups", items: ["general"] }]);
    } finally {
      await application.close();
    }
  });
});
