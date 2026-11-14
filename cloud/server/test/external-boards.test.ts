import { randomUUID } from "node:crypto";
import type {
  DisconnectProjectExternalBoardResponse,
  ExternalItemActivityEntryDto,
  ExternalItemDto,
  GetProjectExternalBoardResponse,
  ListExternalItemActivityResponse,
  ListExternalItemsResponse,
  ProjectDto,
  ProjectExternalBoardDto,
  RequirementsEventDto,
  RequirementsHealthDto,
} from "@suduo/cloud-contracts";
import { formatExternalItemNumber, formatRequirementNumber } from "@suduo/cloud-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addMember, createProject, createRequirement, createUser, setupRoomsTest, type RoomsTestContext, type TestUser } from "./rooms-test-support.js";

/** 需求看板接入 Lark 多维表格（迁移 018，技术设计 6.1 / 七）：项目外部看板配置与外部条目（锚点）。 */

let context: RoomsTestContext;
let alice: TestUser;
let bob: TestUser;
let events: RequirementsEventDto[];

beforeEach(async () => {
  context = await setupRoomsTest({ name: "external_boards" });
  alice = await createUser(context, "Alice");
  bob = await createUser(context, "Bob");
  events = [];
  // 只看外部看板相关的推送（建项目、建需求、归档也会推它们自己的事件）。
  context.events.subscribe((event) => {
    if (event.type === "external_board.changed" || event.type === "external_item.changed") events.push(event);
  });
});

afterEach(async () => {
  await context.close();
});

const MISSING = "00000000-0000-4000-8000-000000000000";

const board = {
  source: "lark",
  site: "lark",
  baseToken: "bascnPipeline01",
  tableId: "tblPipeline01",
  viewId: "vewKanban01",
  url: "https://example.larksuite.com/base/bascnPipeline01?table=tblPipeline01&view=vewKanban01",
  tableName: "Pipeline",
  fieldMapping: { title: "fldTitle", column: "fldStage", priority: "fldPriority", assignee: null, tags: ["fldModule"], links: ["fldPrd"], sections: ["fldNote", "fldTodo"] },
};

function itemPayload(recordId: string, title = `行 ${recordId}`, overrides: Record<string, unknown> = {}) {
  return {
    source: "lark",
    site: "lark",
    baseToken: board.baseToken,
    tableId: board.tableId,
    recordId,
    url: `https://example.larksuite.com/base/${board.baseToken}?table=${board.tableId}&record=${recordId}`,
    title,
    ...overrides,
  };
}

const writePayload = (overrides: Record<string, unknown> = {}) => ({
  operation: "update",
  recordId: "recA",
  fields: [{ name: "进展", value: "接口已联调" }],
  larkUser: { openId: "ou_alice", name: "Alice Lark" },
  origin: { kind: "session", ref: "local-session-1" },
  ...overrides,
});

function inject(user: TestUser | null, method: "GET" | "PUT" | "DELETE" | "POST" | "PATCH", url: string, payload?: unknown) {
  return context.server.inject({
    method,
    url,
    ...(user === null ? {} : { headers: user.headers }),
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

async function ensureItem(user: TestUser, projectId: string, payload: Record<string, unknown>, expectedStatus = 201): Promise<ExternalItemDto> {
  const response = await inject(user, "POST", `/v2/projects/${projectId}/external-items`, payload);
  expect(response.statusCode, response.body).toBe(expectedStatus);
  return response.json<ExternalItemDto>();
}

async function auditRows(projectId: string, action: string) {
  const result = await context.pool.query<{
    actor_id: string;
    resource_type: string;
    resource_id: string;
    requirement_id: string | null;
    external_item_id: string | null;
    before_json: Record<string, unknown> | null;
    after_json: Record<string, unknown> | null;
  }>(
    "SELECT actor_id, resource_type, resource_id, requirement_id, external_item_id, before_json, after_json FROM audit_logs WHERE project_id = $1 AND action = $2 ORDER BY created_at, id",
    [projectId, action],
  );
  return result.rows;
}

describe("项目的外部看板", () => {
  it("没接为 null；接入后读到配置；同样内容再存不写审计、不推送；改了写 updated（前后值）；后写生效", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    // 接入、修改、断开是管理类操作（项目成员与角色 4.3）：Bob 也是管理员；成员 403 见 project-members.test.ts。
    await addMember(context, alice, project.id, bob, "admin");
    const url = `/v2/projects/${project.id}/external-board`;
    expect((await inject(bob, "GET", url)).json<GetProjectExternalBoardResponse>()).toEqual({ board: null, knownTables: [] });

    const connected = await inject(alice, "PUT", url, board);
    expect(connected.statusCode, connected.body).toBe(200);
    const dto = connected.json<ProjectExternalBoardDto>();
    expect(dto).toMatchObject({
      projectId: project.id,
      source: "lark",
      site: "lark",
      baseToken: board.baseToken,
      tableId: board.tableId,
      viewId: board.viewId,
      url: board.url,
      tableName: "Pipeline",
      fieldMapping: board.fieldMapping,
      createdBy: { id: alice.id, displayName: "Alice" },
      updatedBy: { id: alice.id, displayName: "Alice" },
    });
    expect((await inject(bob, "GET", url)).json<GetProjectExternalBoardResponse>().board).toEqual(dto);
    expect(events.map((event) => [event.type, event.projectId])).toEqual([["external_board.changed", project.id]]);
    const connectedAudit = await auditRows(project.id, "external_board.connected");
    expect(connectedAudit).toHaveLength(1);
    expect(connectedAudit[0]).toMatchObject({ actor_id: alice.id, resource_type: "external_board", resource_id: dto.id, requirement_id: null, external_item_id: null, before_json: null });
    expect(connectedAudit[0]!.after_json).toMatchObject({ tableId: board.tableId, fieldMapping: board.fieldMapping });

    // 同样内容（字段对应的键顺序不同也算同样）：不写审计、不推送，原样返回。
    const same = await inject(bob, "PUT", url, { ...board, fieldMapping: Object.fromEntries(Object.entries(board.fieldMapping).reverse()) });
    expect(same.json<ProjectExternalBoardDto>()).toEqual(dto);
    expect(events).toHaveLength(1);
    expect(await auditRows(project.id, "external_board.updated")).toHaveLength(0);

    // Bob 换了视图与对应：合并写，记下谁改的；创建人不变。
    const withoutView: Record<string, unknown> = { ...board, tableName: "Pipeline v2", fieldMapping: { ...board.fieldMapping, priority: null } };
    delete withoutView["viewId"];
    const changed = await inject(bob, "PUT", url, withoutView);
    expect(changed.statusCode).toBe(200);
    expect(changed.json<ProjectExternalBoardDto>()).toMatchObject({
      id: dto.id,
      viewId: null,
      tableName: "Pipeline v2",
      fieldMapping: { priority: null },
      createdBy: { id: alice.id },
      updatedBy: { id: bob.id },
    });
    const updatedAudit = await auditRows(project.id, "external_board.updated");
    expect(updatedAudit).toHaveLength(1);
    expect(updatedAudit[0]).toMatchObject({ actor_id: bob.id, resource_id: dto.id, before_json: { viewId: board.viewId, tableName: "Pipeline" }, after_json: { viewId: null, tableName: "Pipeline v2" } });
    expect(events.map((event) => event.type)).toEqual(["external_board.changed", "external_board.changed"]);

    // 两个人同时接不同的表：都成功（不拒绝），后写的生效，两次都有记录。
    const results = await Promise.all([
      inject(alice, "PUT", url, { ...board, tableId: "tblConcurrentA" }),
      inject(bob, "PUT", url, { ...board, tableId: "tblConcurrentB" }),
    ]);
    expect(results.map((result) => result.statusCode)).toEqual([200, 200]);
    const final = (await inject(alice, "GET", url)).json<GetProjectExternalBoardResponse>().board!;
    expect(["tblConcurrentA", "tblConcurrentB"]).toContain(final.tableId);
    expect(await auditRows(project.id, "external_board.updated")).toHaveLength(3);
    expect((await context.pool.query("SELECT 1 FROM project_external_boards WHERE project_id = $1", [project.id])).rowCount).toBe(1);
  });

  it("断开：删配置、写审计、推送；没接时断开照样成功（不写审计、不推送）；外部条目不删；之后可以重新接", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    await addMember(context, alice, project.id, bob, "admin");
    const url = `/v2/projects/${project.id}/external-board`;
    const notConnected = await inject(alice, "DELETE", url);
    expect(notConnected.statusCode).toBe(200);
    expect(notConnected.json<DisconnectProjectExternalBoardResponse>()).toEqual({ disconnected: false });
    expect(events).toHaveLength(0);

    const dto = (await inject(alice, "PUT", url, board)).json<ProjectExternalBoardDto>();
    const item = await ensureItem(alice, project.id, itemPayload("recA"));
    events = [];
    const disconnected = await inject(bob, "DELETE", url);
    expect(disconnected.json<DisconnectProjectExternalBoardResponse>()).toEqual({ disconnected: true });
    expect(events.map((event) => event.type)).toEqual(["external_board.changed"]);
    const audit = await auditRows(project.id, "external_board.disconnected");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: bob.id, resource_id: dto.id, after_json: null, before_json: { tableId: board.tableId } });
    expect((await inject(alice, "GET", url)).json<GetProjectExternalBoardResponse>()).toMatchObject({ board: null });
    // 外部条目还在，照常读得到。
    expect((await inject(alice, "GET", `/v2/external-items/${item.id}`)).json<ExternalItemDto>()).toEqual(item);
    expect((await inject(alice, "DELETE", url)).json<DisconnectProjectExternalBoardResponse>()).toEqual({ disconnected: false });
    expect(await auditRows(project.id, "external_board.disconnected")).toHaveLength(1);
    // 重新接：算新接入。
    const again = await inject(alice, "PUT", url, board);
    expect(again.json<ProjectExternalBoardDto>().id).not.toBe(dto.id);
    expect(await auditRows(project.id, "external_board.connected")).toHaveLength(2);
  });

  it("项目归档不挡接入、修改、断开（ADR-0004）；项目不在为 404", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    expect((await inject(alice, "PATCH", `/v2/projects/${project.id}`, { isArchived: true })).statusCode).toBe(200);
    const url = `/v2/projects/${project.id}/external-board`;
    expect((await inject(alice, "PUT", url, board)).statusCode).toBe(200);
    expect((await inject(alice, "PUT", url, { ...board, tableName: "改名" })).statusCode).toBe(200);
    expect((await inject(alice, "DELETE", url)).json<DisconnectProjectExternalBoardResponse>()).toEqual({ disconnected: true });
    for (const method of ["GET", "DELETE"] as const) {
      expect((await inject(alice, method, `/v2/projects/${MISSING}/external-board`)).statusCode).toBe(404);
    }
    expect((await inject(alice, "PUT", `/v2/projects/${MISSING}/external-board`, board)).statusCode).toBe(404);
  });

  it("参数不对报 400（输入校验）；没登录 401", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const url = `/v2/projects/${project.id}/external-board`;
    const bad = async (payload: Record<string, unknown>) => (await inject(alice, "PUT", url, payload)).statusCode;
    expect(await bad({ ...board, source: "jira" })).toBe(400);
    expect(await bad({ ...board, site: "dingtalk" })).toBe(400);
    expect(await bad({ ...board, baseToken: "bad token" })).toBe(400);
    expect(await bad({ ...board, url: "ftp://example.com/base" })).toBe(400);
    expect(await bad({ ...board, tableName: "" })).toBe(400);
    expect(await bad({ ...board, tableName: " \u0000 " })).toBe(400);
    expect(await bad({ ...board, fieldMapping: { ...board.fieldMapping, column: undefined } })).toBe(400);
    expect(await bad({ ...board, fieldMapping: { ...board.fieldMapping, tags: Array.from({ length: 51 }, (_, index) => `fld${String(index)}`) } })).toBe(400);
    expect(await bad({ ...board, fieldMapping: undefined })).toBe(400);
    expect((await inject(alice, "PUT", "/v2/projects/not-a-uuid/external-board", board)).statusCode).toBe(400);
    expect((await inject(null, "GET", url)).statusCode).toBe(401);
    expect((await inject(null, "PUT", url, board)).statusCode).toBe(401);
    expect((await inject(null, "DELETE", url)).statusCode).toBe(401);
    expect(await auditRows(project.id, "external_board.connected")).toHaveLength(0);
  });
});

describe("外部条目", () => {
  it("同一行再建立返回同一个（200），不拒绝；短代号按项目从 1 起、和需求编号各算各的；审计 external_item.created 挂在外部条目上", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const requirement = await createRequirement(context, alice, project.id, { title: "SuDuo 需求" });
    expect(requirement.number).toBe(1);

    const first = await ensureItem(alice, project.id, itemPayload("recA", "注册流程简化"));
    expect(first).toMatchObject({
      projectId: project.id,
      source: "lark",
      site: "lark",
      baseToken: board.baseToken,
      tableId: board.tableId,
      recordId: "recA",
      titleSnapshot: "注册流程简化",
      number: 1,
      createdBy: { id: alice.id, displayName: "Alice" },
    });
    expect(formatExternalItemNumber(first.source, first.number)).toBe("LK-1");
    expect(events.map((event) => [event.type, event.externalItemId, event.what])).toEqual([["external_item.changed", first.id, "item"]]);

    // Bob 从同一行再开一次：合并到同一个，不新取号、不写审计。
    const again = await ensureItem(bob, project.id, itemPayload("recA", "注册流程简化"), 200);
    expect(again).toEqual(first);
    expect(events).toHaveLength(1);

    const second = await ensureItem(bob, project.id, itemPayload("recB"));
    expect(second.number).toBe(2);
    // 需求编号不受影响。
    expect((await createRequirement(context, alice, project.id, { title: "第二条需求" })).number).toBe(2);
    expect(formatRequirementNumber(2)).toBe("REQ-2");
    // 另一个项目从 1 起。
    const otherProject = await createProject(context, alice, "另一个项目", [bob]);
    expect((await ensureItem(alice, otherProject.id, itemPayload("recA"))).number).toBe(1);
    // 换了表的同一 record id 是另一行。
    expect((await ensureItem(alice, project.id, itemPayload("recA", "旧表的行", { tableId: "tblOther" }))).number).toBe(3);

    const created = await auditRows(project.id, "external_item.created");
    expect(created.map((row) => [row.actor_id, row.resource_type, row.resource_id, row.external_item_id, row.requirement_id])).toEqual([
      [alice.id, "external_item", first.id, first.id, null],
      [bob.id, "external_item", second.id, second.id, null],
      [alice.id, "external_item", expect.any(String), expect.any(String), null],
    ]);
    expect(created[0]!.after_json).toMatchObject({ number: 1, recordId: "recA", title: "注册流程简化" });
    const counters = await context.pool.query<{ next_requirement_number: number; next_external_item_number: number }>(
      "SELECT next_requirement_number, next_external_item_number FROM projects WHERE id = $1",
      [project.id],
    );
    expect(counters.rows[0]).toEqual({ next_requirement_number: 3, next_external_item_number: 4 });
  });

  it("同时建立：同一行合并成一个，不同的行依次取号、不留空号", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const same = await Promise.all(Array.from({ length: 5 }, (_, index) => inject(index % 2 === 0 ? alice : bob, "POST", `/v2/projects/${project.id}/external-items`, itemPayload("recSame"))));
    expect(same.map((response) => response.statusCode).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(same.map((response) => response.json<ExternalItemDto>().id)).size).toBe(1);
    const distinct = await Promise.all(Array.from({ length: 6 }, (_, index) => ensureItem(alice, project.id, itemPayload(`rec${String(index)}`))));
    expect(distinct.map((item) => item.number).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(await auditRows(project.id, "external_item.created")).toHaveLength(7);
  });

  it("标题快照：合并时标题变了就更新（推送、不写审计），读不到（空串）不覆盖；换行并成空格、超长截到 200 字符", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const item = await ensureItem(alice, project.id, itemPayload("recA", "旧标题"));
    events = [];
    const renamed = await ensureItem(bob, project.id, itemPayload("recA", "新标题"), 200);
    expect(renamed).toMatchObject({ id: item.id, titleSnapshot: "新标题", number: 1 });
    expect(events.map((event) => [event.type, event.what])).toEqual([["external_item.changed", "item"]]);
    const unknown = await ensureItem(bob, project.id, itemPayload("recA", ""), 200);
    expect(unknown.titleSnapshot).toBe("新标题");
    expect(events).toHaveLength(1);
    const messy = await ensureItem(alice, project.id, itemPayload("recB", `  第一行\n第二行\u0000\t${"长".repeat(300)}`));
    expect(messy.titleSnapshot.startsWith("第一行 第二行 长")).toBe(true);
    expect(Array.from(messy.titleSnapshot)).toHaveLength(200);
    expect(messy.titleSnapshot.endsWith("…")).toBe(true);
    const emptyFirst = await ensureItem(alice, project.id, itemPayload("recC", ""));
    expect(emptyFirst.titleSnapshot).toBe("");
    expect(await auditRows(project.id, "external_item.created")).toHaveLength(3);
  });

  it("PATCH 更新标题快照：后写生效、不写审计；没变不推送；可以清空", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const item = await ensureItem(alice, project.id, itemPayload("recA", "旧标题"));
    events = [];
    const auditBefore = (await context.pool.query("SELECT 1 FROM audit_logs WHERE external_item_id = $1", [item.id])).rowCount;
    const url = `/v2/external-items/${item.id}`;
    const patched = await inject(bob, "PATCH", url, { title: "新标题" });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<ExternalItemDto>()).toMatchObject({ id: item.id, titleSnapshot: "新标题" });
    expect(Date.parse(patched.json<ExternalItemDto>().updatedAt)).toBeGreaterThanOrEqual(Date.parse(item.updatedAt));
    expect(events.map((event) => [event.type, event.externalItemId, event.what])).toEqual([["external_item.changed", item.id, "item"]]);
    expect((await inject(alice, "PATCH", url, { title: "新标题" })).json<ExternalItemDto>().titleSnapshot).toBe("新标题");
    expect(events).toHaveLength(1);
    expect((await inject(alice, "PATCH", url, { title: "" })).json<ExternalItemDto>().titleSnapshot).toBe("");
    expect(events).toHaveLength(2);
    expect((await context.pool.query("SELECT 1 FROM audit_logs WHERE external_item_id = $1", [item.id])).rowCount).toBe(auditBefore);
    expect((await inject(alice, "PATCH", `/v2/external-items/${MISSING}`, { title: "x" })).statusCode).toBe(404);
    expect((await inject(alice, "PATCH", url, {})).statusCode).toBe(400);
    expect((await inject(alice, "PATCH", url, { title: "x".repeat(10_001) })).statusCode).toBe(400);
  });

  it("列表按短代号升序，可按表筛；读一个；项目归档也能建立；参数不对 400、不在 404、没登录 401", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const a = await ensureItem(alice, project.id, itemPayload("recA"));
    const b = await ensureItem(alice, project.id, itemPayload("recB", "另一张表", { tableId: "tblOther" }));
    expect((await inject(alice, "PATCH", `/v2/projects/${project.id}`, { isArchived: true })).statusCode).toBe(200);
    const c = await ensureItem(bob, project.id, itemPayload("recC"));
    const list = (url: string) => inject(bob, "GET", url).then((response) => response.json<ListExternalItemsResponse>().items.map((item) => item.id));
    expect(await list(`/v2/projects/${project.id}/external-items`)).toEqual([a.id, b.id, c.id]);
    expect(await list(`/v2/projects/${project.id}/external-items?tableId=${board.tableId}`)).toEqual([a.id, c.id]);
    expect(await list(`/v2/projects/${project.id}/external-items?baseToken=${board.baseToken}&tableId=tblOther`)).toEqual([b.id]);
    expect(await list(`/v2/projects/${project.id}/external-items?baseToken=bascnNone`)).toEqual([]);
    expect((await inject(bob, "GET", `/v2/external-items/${b.id}`)).json<ExternalItemDto>()).toEqual(b);

    expect((await inject(alice, "GET", `/v2/projects/${MISSING}/external-items`)).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/projects/${MISSING}/external-items`, itemPayload("recA"))).statusCode).toBe(404);
    expect((await inject(alice, "GET", `/v2/external-items/${MISSING}`)).statusCode).toBe(404);
    expect((await inject(alice, "GET", `/v2/projects/${project.id}/external-items?tableId=bad%20id`)).statusCode).toBe(400);
    const badEnsure = async (overrides: Record<string, unknown>) => (await inject(alice, "POST", `/v2/projects/${project.id}/external-items`, itemPayload("recZ", "t", overrides))).statusCode;
    expect(await badEnsure({ source: "jira" })).toBe(400);
    expect(await badEnsure({ site: "x" })).toBe(400);
    expect(await badEnsure({ recordId: "rec/1" })).toBe(400);
    expect(await badEnsure({ url: "javascript:alert(1)" })).toBe(400);
    expect(await badEnsure({ title: undefined })).toBe(400);
    expect((await inject(null, "GET", `/v2/projects/${project.id}/external-items`)).statusCode).toBe(401);
    expect((await inject(null, "POST", `/v2/projects/${project.id}/external-items`, itemPayload("recA"))).statusCode).toBe(401);
    expect((await inject(null, "GET", `/v2/external-items/${a.id}`)).statusCode).toBe(401);
  });
});

describe("写入记录与 SuDuo 动态", () => {
  it("记一条写入：谁、Lark 账号、来自哪里、字段与新值；新值超过 1000 字符截断并标出；推 activity；审计属于外部条目", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const item = await ensureItem(alice, project.id, itemPayload("recA"));
    events = [];
    const long = "长".repeat(1_500);
    const response = await inject(bob, "POST", `/v2/external-items/${item.id}/writes`, writePayload({
      fields: [
        { name: "进展", value: long },
        { name: "状态", value: "测试中\u0000" },
      ],
      larkUser: { openId: "ou_bob", name: "Bob Lark" },
    }));
    expect(response.statusCode, response.body).toBe(201);
    const entry = response.json<ExternalItemActivityEntryDto>();
    expect(entry).toMatchObject({
      externalItemId: item.id,
      actor: { id: bob.id, displayName: "Bob" },
      action: "external_item.written",
      resourceType: "external_item",
      resourceId: item.id,
      write: {
        operation: "update",
        recordId: "recA",
        larkUser: { openId: "ou_bob", name: "Bob Lark" },
        origin: { kind: "session", ref: "local-session-1" },
      },
    });
    const [progress, status] = entry.write!.fields;
    expect(progress).toMatchObject({ name: "进展", truncated: true });
    expect(Array.from(progress!.value)).toHaveLength(1_000);
    expect(progress!.value.endsWith("…")).toBe(true);
    expect(status).toEqual({ name: "状态", value: "测试中" });
    expect(events.map((event) => [event.type, event.projectId, event.externalItemId, event.what])).toEqual([["external_item.changed", project.id, item.id, "activity"]]);
    const audit = await auditRows(project.id, "external_item.written");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: bob.id, resource_type: "external_item", resource_id: item.id, external_item_id: item.id, requirement_id: null, before_json: null });
    expect(audit[0]!.after_json).toEqual(entry.write);

    // 删除没有字段；来自改动提案、没带 ref 也收。
    const deleted = await inject(alice, "POST", `/v2/external-items/${item.id}/writes`, writePayload({ operation: "delete", fields: [], origin: { kind: "proposal" } }));
    expect(deleted.statusCode).toBe(201);
    expect(deleted.json<ExternalItemActivityEntryDto>().write).toMatchObject({ operation: "delete", fields: [], origin: { kind: "proposal", ref: null } });
  });

  it("参数不对 400（字段超过 50 个、种类不认识、缺 Lark 账号）；外部条目不在 404；没登录 401", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const item = await ensureItem(alice, project.id, itemPayload("recA"));
    const url = `/v2/external-items/${item.id}/writes`;
    const status = async (payload: Record<string, unknown>) => (await inject(alice, "POST", url, payload)).statusCode;
    expect(await status(writePayload({ fields: Array.from({ length: 50 }, (_, index) => ({ name: `f${String(index)}`, value: "v" })) }))).toBe(201);
    expect(await status(writePayload({ fields: Array.from({ length: 51 }, (_, index) => ({ name: `f${String(index)}`, value: "v" })) }))).toBe(400);
    expect(await status(writePayload({ operation: "upsert" }))).toBe(400);
    expect(await status(writePayload({ origin: { kind: "room" } }))).toBe(400);
    expect(await status(writePayload({ larkUser: undefined }))).toBe(400);
    expect(await status(writePayload({ larkUser: { openId: "", name: "x" } }))).toBe(400);
    expect(await status(writePayload({ fields: [{ name: "", value: "v" }] }))).toBe(400);
    expect(await status(writePayload({ fields: [{ name: "\u0000", value: "v" }] }))).toBe(400);
    expect(await status(writePayload({ recordId: "rec 1" }))).toBe(400);
    expect((await inject(alice, "POST", `/v2/external-items/${MISSING}/writes`, writePayload())).statusCode).toBe(404);
    expect((await inject(null, "POST", url, writePayload())).statusCode).toBe(401);
    expect(await auditRows(project.id, "external_item.written")).toHaveLength(1);
  });

  it("SuDuo 动态：只看这个外部条目的建立与写入，最新在前，游标分页；不在 404、游标不对 400", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const item = await ensureItem(alice, project.id, itemPayload("recA"));
    const other = await ensureItem(alice, project.id, itemPayload("recB"));
    for (const value of ["一", "二", "三"]) {
      expect((await inject(bob, "POST", `/v2/external-items/${item.id}/writes`, writePayload({ fields: [{ name: "进展", value }] }))).statusCode).toBe(201);
    }
    await inject(bob, "POST", `/v2/external-items/${other.id}/writes`, writePayload({ recordId: "recB" }));
    const url = `/v2/external-items/${item.id}/activity`;
    const all = (await inject(alice, "GET", url)).json<ListExternalItemActivityResponse>();
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((entry) => [entry.action, entry.write?.fields[0]?.value ?? null])).toEqual([
      ["external_item.written", "三"],
      ["external_item.written", "二"],
      ["external_item.written", "一"],
      ["external_item.created", null],
    ]);
    expect(all.items.every((entry) => entry.externalItemId === item.id)).toBe(true);
    expect(all.items[3]).toMatchObject({ actor: { id: alice.id }, write: null, resourceType: "external_item" });

    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page: ListExternalItemActivityResponse = (
        await inject(alice, "GET", `${url}?limit=1${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`)
      ).json<ListExternalItemActivityResponse>();
      paged.push(...page.items.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(paged).toEqual(all.items.map((entry) => entry.id));

    expect((await inject(alice, "GET", `/v2/external-items/${MISSING}/activity`)).statusCode).toBe(404);
    expect((await inject(alice, "GET", `${url}?cursor=bad`)).statusCode).toBe(400);
    expect((await inject(alice, "GET", `${url}?limit=0`)).statusCode).toBe(400);
    expect((await inject(null, "GET", url)).statusCode).toBe(401);
  });
});

describe("审计约束（数据库层）", () => {
  it("外部看板只属于项目；外部条目与改动提案必须挂外部条目、不挂需求；其余照旧必须属于需求；一条审计至多一个挂载目标", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const requirement = await createRequirement(context, alice, project.id);
    const item = await ensureItem(alice, project.id, itemPayload("recA"));
    const insert = (resourceType: string, requirementId: string | null, externalItemId: string | null) =>
      context.pool.query(
        `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, external_item_id, resource_type, resource_id, action)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'test.action')`,
        [randomUUID(), alice.id, project.id, requirementId, externalItemId, resourceType, randomUUID()],
      );
    await expect(insert("external_board", null, null)).resolves.toBeDefined();
    await expect(insert("external_item", null, item.id)).resolves.toBeDefined();
    await expect(insert("change_proposal", null, item.id)).resolves.toBeDefined();
    // 外部条目审计的 external_item_id 不是外键：外部条目以后不在了，审计照样留着。
    await expect(insert("external_item", null, randomUUID())).resolves.toBeDefined();
    await expect(insert("requirement", requirement.id, null)).resolves.toBeDefined();
    await expect(insert("room", null, null)).resolves.toBeDefined();

    const scope = { constraint: "audit_logs_requirement_scope" };
    await expect(insert("external_board", requirement.id, null)).rejects.toMatchObject(scope);
    await expect(insert("external_board", null, item.id)).rejects.toMatchObject(scope);
    await expect(insert("external_item", null, null)).rejects.toMatchObject(scope);
    await expect(insert("change_proposal", null, null)).rejects.toMatchObject(scope);
    await expect(insert("external_item", requirement.id, item.id)).rejects.toMatchObject({ constraint: expect.stringMatching(/^audit_logs_(requirement_scope|single_target)$/u) });
    await expect(insert("comment", null, null)).rejects.toMatchObject(scope);
    await expect(insert("comment", null, item.id)).rejects.toMatchObject(scope);
    await expect(insert("comment", requirement.id, item.id)).rejects.toMatchObject({ constraint: "audit_logs_single_target" });
    await expect(insert("unknown_type", requirement.id, null)).rejects.toMatchObject({ constraint: "audit_logs_resource_type_fixed" });
  });
});

it("健康检查声明 external_board_v1", async () => {
  const health = (await context.server.inject({ method: "GET", url: "/v2/health" })).json<RequirementsHealthDto>();
  expect(health.features).toContain("external_board_v1");
});

describe("项目的工作方式档位（迁移 023；需求「项目记忆、知识库与工作方式」K3）", () => {
  it("缺省是轻量；管理员能改，后写生效、内容没变不写审计不推送；成员不能改；取值不对 400", async () => {
    const project = await createProject(context, alice, "订单中心", [bob]);
    const url = `/v2/projects/${project.id}`;
    const changes: RequirementsEventDto[] = [];
    context.events.subscribe((event) => {
      if (event.type === "project.changed") changes.push(event);
    });
    expect((await inject(alice, "GET", url)).json<ProjectDto>().playbook).toBe("light");

    const switched = await inject(alice, "PATCH", url, { playbook: "docs" });
    expect(switched.statusCode, switched.body).toBe(200);
    expect(switched.json<ProjectDto>()).toMatchObject({ playbook: "docs", name: "订单中心", isArchived: false });
    expect(changes).toHaveLength(1);
    const audit = await auditRows(project.id, "project.updated");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.before_json).toMatchObject({ playbook: "light" });
    expect(audit[0]!.after_json).toMatchObject({ playbook: "docs" });

    // 同样的值再存：不算改动。
    expect((await inject(alice, "PATCH", url, { playbook: "docs" })).statusCode).toBe(200);
    expect(changes).toHaveLength(1);
    expect(await auditRows(project.id, "project.updated")).toHaveLength(1);

    // 只改名不动档位。
    expect((await inject(alice, "PATCH", url, { name: "订单中心 2" })).json<ProjectDto>()).toMatchObject({ playbook: "docs", name: "订单中心 2" });
    // 名字和档位一起改：一次改动、一条审计，两样都生效。
    expect((await inject(alice, "PATCH", url, { name: "订单中心 3", playbook: "light" })).json<ProjectDto>()).toMatchObject({ playbook: "light", name: "订单中心 3" });
    const both = await auditRows(project.id, "project.updated");
    expect(both).toHaveLength(3);
    expect(both.some((row) => (row.after_json as { playbook?: string; name?: string }).playbook === "light" && (row.after_json as { name?: string }).name === "订单中心 3")).toBe(true);
    expect((await inject(alice, "PATCH", url, { playbook: "docs" })).statusCode).toBe(200);

    // 成员不能改（管理类操作）；取值不认识是输入校验。
    expect((await inject(bob, "PATCH", url, { playbook: "light" })).statusCode).toBe(403);
    expect((await inject(alice, "PATCH", url, { playbook: "strict" })).statusCode).toBe(400);
    // 项目列表里也带。
    const list = (await inject(bob, "GET", "/v2/projects")).json<{ items: ProjectDto[] }>();
    expect(list.items.find((item) => item.id === project.id)?.playbook).toBe("docs");
  });

  it("健康检查声明 project_playbook_v1", async () => {
    const health = (await context.server.inject({ method: "GET", url: "/v2/health" })).json<RequirementsHealthDto>();
    expect(health.features).toContain("project_playbook_v1");
  });
});

describe("外部看板里由团队指定哪几列算结束（K3 / KB3）", () => {
  it("带了就存（去空白、去重）；没带时分列字段没换就保留、换了就清掉；可以清成一列都不算", async () => {
    const project = await createProject(context, alice, "订单中心", []);
    const url = `/v2/projects/${project.id}/external-board`;
    const ended = { done: ["已上线", " 已上线 ", "已验收入库"], cancelled: ["已取消"] };
    const saved = await inject(alice, "PUT", url, { ...board, fieldMapping: { ...board.fieldMapping, endedColumns: ended } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toEqual({ done: ["已上线", "已验收入库"], cancelled: ["已取消"] });

    // 旧客户端保存字段对应时不会带这一项：分列字段没换，团队指定的不能因此丢掉。
    const kept = await inject(alice, "PUT", url, { ...board, tableName: "Pipeline v2" });
    expect(kept.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toEqual({ done: ["已上线", "已验收入库"], cancelled: ["已取消"] });

    // 清成一列都不算：带一个空的。
    const cleared = await inject(alice, "PUT", url, { ...board, fieldMapping: { ...board.fieldMapping, endedColumns: { done: [], cancelled: [] } } });
    expect(cleared.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toEqual({ done: [], cancelled: [] });

    // 换了分列字段：原来的选项名不再作数。
    await inject(alice, "PUT", url, { ...board, fieldMapping: { ...board.fieldMapping, endedColumns: ended } });
    const moved = await inject(alice, "PUT", url, { ...board, fieldMapping: { ...board.fieldMapping, column: "fldStatus" } });
    expect(moved.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toBeUndefined();
    expect((await inject(alice, "GET", url)).json<GetProjectExternalBoardResponse>().board?.fieldMapping.endedColumns).toBeUndefined();

    // 换分列字段的同时带着新的结束列：按带的存。
    const together = await inject(alice, "PUT", url, { ...board, fieldMapping: { ...board.fieldMapping, column: "fldStage", endedColumns: { done: ["Released"], cancelled: [] } } });
    expect(together.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toEqual({ done: ["Released"], cancelled: [] });

    // 换了一张表（分列字段的 id 恰好一样，比如复制出来的表）：原来表上的列名也不再作数。
    const copied = await inject(alice, "PUT", url, { ...board, tableId: "tblCopied", fieldMapping: { ...board.fieldMapping, column: "fldStage" } });
    expect(copied.statusCode, copied.body).toBe(200);
    expect(copied.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toBeUndefined();
  });

  it("同一个名字两类都写了只算做完了；名字里存不进库的字符去掉，不报 500", async () => {
    const project = await createProject(context, alice, "订单中心", []);
    const url = `/v2/projects/${project.id}/external-board`;
    const saved = await inject(alice, "PUT", url, {
      ...board,
      fieldMapping: { ...board.fieldMapping, endedColumns: { done: ["已上线", "已\u0000验收"], cancelled: ["已上线", "已取消"] } },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<ProjectExternalBoardDto>().fieldMapping.endedColumns).toEqual({ done: ["已上线", "已验收"], cancelled: ["已取消"] });
  });

  it("样子不对报 400：缺一类、名字是空的、名字太长", async () => {
    const project = await createProject(context, alice, "订单中心", []);
    const url = `/v2/projects/${project.id}/external-board`;
    const put = (endedColumns: unknown) => inject(alice, "PUT", url, { ...board, fieldMapping: { ...board.fieldMapping, endedColumns } });
    expect((await put({ done: ["已上线"] })).statusCode).toBe(400);
    expect((await put({ done: [""], cancelled: [] })).statusCode).toBe(400);
    expect((await put({ done: ["x".repeat(201)], cancelled: [] })).statusCode).toBe(400);
  });
});
