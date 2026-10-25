import { randomUUID } from "node:crypto";
import type {
  AgentRunSummaryDto,
  ExternalAiActivityDto,
  ExternalItemDto,
  ExternalSharedItemDetailDto,
  ListExternalAiActivityResponse,
  ListExternalItemsResponse,
  ListExternalSharedItemsResponse,
  ListRoomMembersResponse,
  ListRoomsResponse,
  ListSharedItemsResponse,
  RequirementsEventDto,
  RoomDto,
  RoomEventDto,
  SharedItemDetailDto,
} from "@suduo/cloud-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createProject,
  createRequirement,
  createUser,
  openShare,
  registerAgent,
  sendMessage,
  setupRoomsTest,
  type RoomsTestContext,
  type TestUser,
} from "./rooms-test-support.js";

/**
 * 需求看板接入 Lark X5（迁移 019，技术设计 6.1 / 七 / K21）：讨论、共享对象、协作记录挂在外部条目（锚点）上；
 * 项目房间列表的 targets（缺省不含外部讨论，老客户端照旧）；外部条目列表带讨论数与未读；外部讨论任务的读取说明。
 */

let context: RoomsTestContext;
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
let events: RequirementsEventDto[];
let roomEvents: RoomEventDto[];

beforeEach(async () => {
  context = await setupRoomsTest({ name: "external_targets" });
  alice = await createUser(context, "Alice");
  bob = await createUser(context, "Bob");
  carol = await createUser(context, "Carol");
  events = [];
  roomEvents = [];
  context.events.subscribe((event) => events.push(event));
  context.rooms.realtime.subscribe((event) => roomEvents.push(event));
});

afterEach(async () => {
  await context.close();
});

const MISSING = "00000000-0000-4000-8000-000000000000";
const handoff = { summary: "注册流程做完一半", decisions: ["先发验证码"], todo: ["补测试"], risks: [], branch: "suduo/LK-1-codex", files: ["src/register.ts"] };

function inject(user: TestUser, method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) {
  return context.server.inject({
    method,
    url,
    headers: user.headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

async function json<T>(user: TestUser, method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown, status = 200): Promise<T> {
  const response = await inject(user, method, url, payload);
  expect(response.statusCode, response.body).toBe(status);
  return response.json<T>();
}

async function anchor(projectId: string, recordId = "recA", title = "注册流程简化"): Promise<ExternalItemDto> {
  return json<ExternalItemDto>(
    alice,
    "POST",
    `/v2/projects/${projectId}/external-items`,
    {
      source: "lark",
      site: "lark",
      baseToken: "bascnPipeline01",
      tableId: "tblPipeline01",
      recordId,
      url: `https://example.larksuite.com/base/bascnPipeline01?table=tblPipeline01&record=${recordId}`,
      title,
    },
    201,
  );
}

async function audits(projectId: string, action: string) {
  const result = await context.pool.query<{ resource_type: string; requirement_id: string | null; external_item_id: string | null; after_json: Record<string, unknown> | null }>(
    "SELECT resource_type, requirement_id, external_item_id, after_json FROM audit_logs WHERE project_id = $1 AND action = $2 ORDER BY created_at, id",
    [projectId, action],
  );
  return result.rows;
}

describe("外部讨论", () => {
  it("在外部条目上建讨论：初始成员只有创建人 + 拉的人；缺省英文兜底名；审计带外部条目；推 room.changed 与 external_item.changed(rooms)", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const item = await anchor(project.id);
    events.length = 0;
    roomEvents.length = 0;

    const room = await json<RoomDto>(bob, "POST", `/v2/external-items/${item.id}/rooms`, { name: "注册流程简化 讨论", memberIds: [carol.id] }, 201);
    expect(room).toMatchObject({
      projectId: project.id,
      kind: "external",
      name: "注册流程简化 讨论",
      requirement: null,
      externalItem: {
        id: item.id,
        number: 1,
        title: "注册流程简化",
        url: item.url,
        source: "lark",
        site: "lark",
        baseToken: "bascnPipeline01",
        tableId: "tblPipeline01",
        recordId: "recA",
      },
      memberCount: 2,
      viewer: { joined: true },
    });
    const members = await json<ListRoomMembersResponse>(alice, "GET", `/v2/rooms/${room.id}/members`);
    expect(members.items.map((member) => member.user.id).sort()).toEqual([bob.id, carol.id].sort());
    expect(events).toEqual([expect.objectContaining({ type: "external_item.changed", projectId: project.id, externalItemId: item.id, what: "rooms" })]);
    expect(roomEvents.map((event) => event.type)).toEqual(["room.changed"]);
    const created = await audits(project.id, "room.created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ resource_type: "room", requirement_id: null, external_item_id: item.id });
    expect(created[0]!.after_json).toMatchObject({ kind: "external", externalItemId: item.id, memberIds: [bob.id, carol.id].sort() });

    // 不带名字：英文兜底「<标题> room」；标题为空时用短代号。
    const fallback = await json<RoomDto>(alice, "POST", `/v2/external-items/${item.id}/rooms`, undefined, 201);
    expect(fallback.name).toBe("注册流程简化 room");
    const untitled = await anchor(project.id, "recB", "");
    expect((await json<RoomDto>(alice, "POST", `/v2/external-items/${untitled.id}/rooms`, {}, 201)).name).toBe("LK-2 room");

    const listed = await json<ListRoomsResponse>(alice, "GET", `/v2/external-items/${item.id}/rooms`);
    expect(listed.items.map((entry) => entry.id)).toEqual([room.id, fallback.id]);
    expect((await inject(alice, "GET", `/v2/external-items/${MISSING}/rooms`)).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/external-items/${MISSING}/rooms`, {})).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/external-items/${item.id}/rooms`, { memberIds: [MISSING] })).statusCode).toBe(400);
  });

  it("项目房间列表：缺省（老客户端）只有项目讨论 + 需求讨论；targets=external / all；参数不认识报 400", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const requirement = await createRequirement(context, alice, project.id, { title: "技术需求" });
    const requirementRoom = await json<RoomDto>(alice, "POST", `/v2/requirements/${requirement.id}/rooms`, { name: "REQ-1 讨论" }, 201);
    const item = await anchor(project.id);
    const externalRoom = await json<RoomDto>(alice, "POST", `/v2/external-items/${item.id}/rooms`, { name: "外部讨论" }, 201);
    const kinds = async (query: string) =>
      (await json<ListRoomsResponse>(alice, "GET", `/v2/projects/${project.id}/rooms${query}`)).items.map((room) => [room.kind, room.id]);

    const legacy = await kinds("");
    expect(legacy.map(([kind]) => kind).sort()).toEqual(["project_default", "requirement"]);
    expect(legacy.map(([, id]) => id)).toContain(requirementRoom.id);
    expect(await kinds("?targets=requirement")).toEqual(legacy);
    expect((await kinds("?targets=external")).map(([kind, id]) => (kind === "external" ? id : kind))).toEqual(["project_default", externalRoom.id]);
    const all = await kinds("?targets=all");
    expect(all.map(([kind]) => kind).sort()).toEqual(["external", "project_default", "requirement"]);
    // 需求讨论的 externalItem 为 null。
    const requirementDto = (await json<ListRoomsResponse>(alice, "GET", `/v2/projects/${project.id}/rooms?targets=all`)).items.find((room) => room.id === requirementRoom.id);
    expect(requirementDto).toMatchObject({ externalItem: null, requirement: { id: requirement.id } });
    expect((await inject(alice, "GET", `/v2/projects/${project.id}/rooms?targets=lark`)).statusCode).toBe(400);
  });

  it("发言即加入、已读、改名 / 归档的审计带外部条目；共享开关的审计也带", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const item = await anchor(project.id);
    const room = await json<RoomDto>(alice, "POST", `/v2/external-items/${item.id}/rooms`, { name: "外部讨论" }, 201);
    roomEvents.length = 0;
    await sendMessage(context, bob, room.id, { body: "我也来看看" });
    expect(roomEvents.map((event) => event.type)).toEqual(["room.message", "room.members"]);
    const members = await json<ListRoomMembersResponse>(alice, "GET", `/v2/rooms/${room.id}/members`);
    expect(members.items.map((member) => member.user.id).sort()).toEqual([alice.id, bob.id].sort());

    await json<RoomDto>(alice, "PATCH", `/v2/rooms/${room.id}`, { name: "改过的名字" });
    await json<RoomDto>(alice, "PATCH", `/v2/rooms/${room.id}`, { archived: true });
    for (const action of ["room.renamed", "room.archived"]) {
      expect(await audits(project.id, action)).toEqual([expect.objectContaining({ requirement_id: null, external_item_id: item.id })]);
    }
    await json<RoomDto>(alice, "PATCH", `/v2/rooms/${room.id}`, { archived: false });

    const agent = await registerAgent(context, alice);
    await openShare(context, alice, room.id, agent.id);
    expect(await audits(project.id, "agent_share.opened")).toEqual([expect.objectContaining({ requirement_id: null, external_item_id: item.id })]);
  });

  it("外部条目列表带 counts=1 时有讨论数（含已归档）与看的人的未读（只算没归档、已加入的）；缺省不算", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const first = await anchor(project.id, "recA");
    const second = await anchor(project.id, "recB", "另一行");
    const room = await json<RoomDto>(alice, "POST", `/v2/external-items/${first.id}/rooms`, { name: "讨论一", memberIds: [bob.id] }, 201);
    const archived = await json<RoomDto>(alice, "POST", `/v2/external-items/${first.id}/rooms`, { name: "讨论二", memberIds: [bob.id] }, 201);
    await sendMessage(context, alice, room.id, { body: "第一条" });
    await sendMessage(context, alice, room.id, { body: "第二条" });
    await sendMessage(context, alice, archived.id, { body: "归档前的一条" });
    await json<RoomDto>(alice, "PATCH", `/v2/rooms/${archived.id}`, { archived: true });

    const counts = async (user: TestUser) =>
      Object.fromEntries(
        (await json<ListExternalItemsResponse>(user, "GET", `/v2/projects/${project.id}/external-items?counts=1`)).items.map((item) => [
          item.id,
          [item.roomCount, item.unreadCount],
        ]),
      );
    expect(await counts(bob)).toEqual({ [first.id]: [2, 2], [second.id]: [0, 0] });
    // 自己发的不算未读；不是成员的没有未读。
    expect(await counts(alice)).toEqual({ [first.id]: [2, 0], [second.id]: [0, 0] });
    expect(await counts(carol)).toEqual({ [first.id]: [2, 0], [second.id]: [0, 0] });
    await json(bob, "POST", `/v2/rooms/${room.id}/read`, { upToSeq: 100 });
    expect(await counts(bob)).toEqual({ [first.id]: [2, 0], [second.id]: [0, 0] });
    const plain = await json<ListExternalItemsResponse>(bob, "GET", `/v2/projects/${project.id}/external-items`);
    expect(plain.items[0]).not.toHaveProperty("roomCount");
    expect((await inject(bob, "GET", `/v2/projects/${project.id}/external-items?counts=yes`)).statusCode).toBe(400);
  });

  it("看板配置带这个项目接过的全部表（现在的与换表前的，断开后也还在）", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const url = `/v2/projects/${project.id}/external-board`;
    expect(await json(alice, "GET", url)).toEqual({ board: null, knownTables: [] });
    const board = {
      source: "lark",
      site: "lark",
      baseToken: "bascnPipeline01",
      tableId: "tblPipeline01",
      url: "https://example.larksuite.com/base/bascnPipeline01?table=tblPipeline01",
      tableName: "需求",
      fieldMapping: { title: "fldTitle", column: "fldStage", priority: null, assignee: null, tags: [], links: [], sections: [] },
    };
    await json(alice, "PUT", url, board);
    await json(alice, "PUT", url, { ...board, tableId: "tblNew01" });
    const known = await json<{ knownTables: Array<{ baseToken: string; tableId: string }> }>(bob, "GET", url);
    expect(known.knownTables).toEqual([
      { baseToken: "bascnPipeline01", tableId: "tblNew01" },
      { baseToken: "bascnPipeline01", tableId: "tblPipeline01" },
    ]);
    await context.server.inject({ method: "DELETE", url, headers: alice.headers });
    expect((await json<{ board: unknown; knownTables: unknown[] }>(bob, "GET", url)).knownTables).toHaveLength(2);
  });

  it("外部讨论任务的读取说明：progress / complete 带了就记下、没带不改；重试清掉", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const item = await anchor(project.id);
    const room = await json<RoomDto>(alice, "POST", `/v2/external-items/${item.id}/rooms`, { name: "外部讨论" }, 201);
    const agent = await registerAgent(context, alice);
    await openShare(context, alice, room.id, agent.id);
    const message = await sendMessage(context, bob, room.id, { body: "@Codex 要不要强制验证手机号？", mentions: [{ kind: "agent", id: agent.id }] });
    const run = message.runs[0]!;
    await json(alice, "POST", `/v2/agent-runs/${run.id}/start`);
    const progressed = await json<AgentRunSummaryDto>(alice, "POST", `/v2/agent-runs/${run.id}/progress`, {
      progress: "Thinking",
      progressCode: "thinking",
      contextCode: "owner_lark_signed_out",
      contextParams: { owner: "Alice" },
    });
    expect(progressed).toMatchObject({ contextCode: "owner_lark_signed_out", contextParams: { owner: "Alice" } });
    // 没带读取说明的进度不改它。
    expect(await json<AgentRunSummaryDto>(alice, "POST", `/v2/agent-runs/${run.id}/progress`, { progress: "Thinking" })).toMatchObject({
      contextCode: "owner_lark_signed_out",
    });
    const completed = await json<AgentRunSummaryDto>(alice, "POST", `/v2/agent-runs/${run.id}/complete`, {
      replyBody: "建议先不强制。",
      summary: "建议先不强制。",
      events: [],
      contextCode: "owner_lark_read",
      contextParams: { owner: "Alice" },
    });
    expect(completed).toMatchObject({ status: "completed", contextCode: "owner_lark_read", contextParams: { owner: "Alice" } });

    // 失败收尾也能带；触发人重试后清掉（新一轮由所有者本机重新报）。
    const again = await sendMessage(context, bob, room.id, { body: "@Codex 再想想", mentions: [{ kind: "agent", id: agent.id }] });
    const second = again.runs[0]!;
    await json(alice, "POST", `/v2/agent-runs/${second.id}/start`);
    const failed = await json<AgentRunSummaryDto>(alice, "POST", `/v2/agent-runs/${second.id}/finish`, {
      status: "failed",
      reason: "boom",
      contextCode: "owner_lark_no_access",
      contextParams: { owner: "Alice" },
    });
    expect(failed).toMatchObject({ status: "failed", contextCode: "owner_lark_no_access" });
    expect(await json<AgentRunSummaryDto>(bob, "POST", `/v2/agent-runs/${second.id}/retry`)).toMatchObject({ status: "queued", contextCode: null, contextParams: null });
    // 老本机不带这两项：照旧。
    expect((await inject(alice, "POST", `/v2/agent-runs/${second.id}/progress`, { progress: "x", contextCode: "" })).statusCode).toBe(400);
  });
});

describe("外部条目上的共享对象与协作记录", () => {
  it("共享对象：发布 / 列表 / 读 / 撤回；新 DTO 带 externalItemId 不带 requirementId；审计挂外部条目；推 external_item.changed(shared_items)；需求的接口不变", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const item = await anchor(project.id);
    const requirement = await createRequirement(context, alice, project.id, { title: "技术需求" });
    events.length = 0;

    const published = await json<ExternalSharedItemDetailDto>(
      alice,
      "POST",
      `/v2/external-items/${item.id}/shared-items`,
      { kind: "handoff", title: "交接：注册流程", content: handoff, agentId: "codex", sessionRef: "local-1" },
      201,
    );
    expect(published).toMatchObject({ externalItemId: item.id, kind: "handoff", title: "交接：注册流程", content: handoff, readCount: 0 });
    expect(published).not.toHaveProperty("requirementId");
    expect(events).toEqual([expect.objectContaining({ type: "external_item.changed", externalItemId: item.id, what: "shared_items" })]);
    expect(await audits(project.id, "shared_item.published")).toEqual([expect.objectContaining({ resource_type: "shared_item", requirement_id: null, external_item_id: item.id })]);

    const list = await json<ListExternalSharedItemsResponse>(bob, "GET", `/v2/external-items/${item.id}/shared-items`);
    expect(list.items).toEqual([expect.objectContaining({ id: published.id, externalItemId: item.id })]);
    expect(list.items[0]).not.toHaveProperty("content");
    // 需求上看不到外部条目的共享对象；需求的回包仍带 requirementId。
    expect((await json<ListSharedItemsResponse>(bob, "GET", `/v2/requirements/${requirement.id}/shared-items`)).items).toEqual([]);
    const requirementItem = await json<SharedItemDetailDto>(alice, "POST", `/v2/requirements/${requirement.id}/shared-items`, { kind: "handoff", title: "需求交接", content: handoff }, 201);
    expect(requirementItem).toMatchObject({ requirementId: requirement.id });
    expect(requirementItem).not.toHaveProperty("externalItemId");
    expect((await json<ListExternalSharedItemsResponse>(bob, "GET", `/v2/external-items/${item.id}/shared-items`)).items).toHaveLength(1);

    const read = await json<ExternalSharedItemDetailDto>(bob, "GET", `/v2/shared-items/${published.id}`);
    expect(read).toMatchObject({ externalItemId: item.id, readCount: 1, content: handoff });
    events.length = 0;
    const retracted = await json<ExternalSharedItemDetailDto>(carol, "POST", `/v2/shared-items/${published.id}/retract`);
    expect(retracted).toMatchObject({ externalItemId: item.id, content: null, retractedBy: { id: carol.id } });
    expect(events).toEqual([expect.objectContaining({ type: "external_item.changed", externalItemId: item.id, what: "shared_items" })]);
    expect(await audits(project.id, "shared_item.retracted")).toEqual([expect.objectContaining({ requirement_id: null, external_item_id: item.id })]);
    expect((await inject(alice, "GET", `/v2/external-items/${MISSING}/shared-items`)).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/external-items/${MISSING}/shared-items`, { kind: "handoff", title: "x", content: handoff })).statusCode).toBe(404);
  });

  it("协作记录：两条 ON CONFLICT 各管各的（同一编号在需求与外部条目上互不覆盖）；再报更新状态；旧状态不盖新状态；推 external_item.changed(ai_activity)", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const item = await anchor(project.id);
    const requirement = await createRequirement(context, alice, project.id, { title: "技术需求" });
    const url = `/v2/external-items/${item.id}/ai-activity`;
    events.length = 0;
    const started = await json<ExternalAiActivityDto>(alice, "POST", url, { localRef: "session-1", agentId: "codex", kind: "session", status: "opened", occurredAt: "2026-10-17T01:00:00.000Z" });
    expect(started).toMatchObject({ externalItemId: item.id, member: { id: alice.id }, kind: "session", status: "opened" });
    expect(started).not.toHaveProperty("requirementId");
    expect(events).toEqual([expect.objectContaining({ type: "external_item.changed", externalItemId: item.id, what: "ai_activity" })]);

    // 同一个本机编号也报到需求上：各是各的一条。
    await json(alice, "POST", `/v2/requirements/${requirement.id}/ai-activity`, { localRef: "session-1", agentId: "codex", kind: "session", status: "opened" });
    const updated = await json<ExternalAiActivityDto>(alice, "POST", url, { localRef: "session-1", agentId: "claude-code", kind: "session", status: "completed", occurredAt: "2026-10-17T02:00:00.000Z" });
    expect(updated).toMatchObject({ id: started.id, status: "completed", agentId: "claude-code" });
    events.length = 0;
    const stale = await json<ExternalAiActivityDto>(alice, "POST", url, { localRef: "session-1", agentId: "codex", kind: "session", status: "opened", occurredAt: "2026-10-17T01:30:00.000Z" });
    expect(stale).toMatchObject({ id: started.id, status: "completed" });
    expect(events).toEqual([]);
    // 别的成员同一个编号：另一条。
    await json(bob, "POST", url, { localRef: "session-1", agentId: "codex", kind: "session", status: "opened" });

    const listed = await json<ListExternalAiActivityResponse>(carol, "GET", url);
    expect(listed.items).toHaveLength(2);
    expect(listed.items.every((entry) => entry.externalItemId === item.id)).toBe(true);
    const requirementList = await json<{ items: Array<{ requirementId: string; status: string }> }>(carol, "GET", `/v2/requirements/${requirement.id}/ai-activity`);
    expect(requirementList.items).toEqual([expect.objectContaining({ requirementId: requirement.id, status: "opened" })]);
    expect((await inject(alice, "GET", `/v2/external-items/${MISSING}/ai-activity`)).statusCode).toBe(404);
  });

  it("数据库约束：共享对象 / 协作记录恰好挂一个目标；外部讨论的形状", async () => {
    const project = await createProject(context, alice, "商城", [bob, carol]);
    const item = await anchor(project.id);
    const requirement = await createRequirement(context, alice, project.id, { title: "技术需求" });
    await expect(
      context.pool.query(
        `INSERT INTO requirement_shared_items (id, project_id, requirement_id, external_item_id, kind, title, content, size_bytes, published_by)
         VALUES ($1, $2, $3, $4, 'handoff', 't', '{}'::jsonb, 2, $5)`,
        [randomUUID(), project.id, requirement.id, item.id, alice.id],
      ),
    ).rejects.toMatchObject({ constraint: "requirement_shared_items_single_target" });
    await expect(
      context.pool.query(
        `INSERT INTO requirement_ai_activity (id, project_id, member_id, local_ref, agent_id, kind, status, occurred_at)
         VALUES ($1, $2, $3, 'x', 'codex', 'session', 'opened', now())`,
        [randomUUID(), project.id, alice.id],
      ),
    ).rejects.toMatchObject({ constraint: "requirement_ai_activity_single_target" });
    await expect(
      context.pool.query("INSERT INTO rooms (id, project_id, kind, name) VALUES ($1, $2, 'external', 'x')", [randomUUID(), project.id]),
    ).rejects.toMatchObject({ constraint: "rooms_kind_shape" });
    await expect(
      context.pool.query("INSERT INTO rooms (id, project_id, requirement_id, external_item_id, kind, name) VALUES ($1, $2, $3, $4, 'requirement', 'x')", [
        randomUUID(),
        project.id,
        requirement.id,
        item.id,
      ]),
    ).rejects.toMatchObject({ constraint: "rooms_kind_shape" });
  });
});
