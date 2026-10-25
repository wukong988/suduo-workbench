import { randomUUID } from "node:crypto";
import type {
  AgentDto,
  AgentRunSummaryDto,
  ChangeProposalDto,
  ExternalItemDto,
  ListChangeProposalsResponse,
  ListExternalItemActivityResponse,
  ListRoomMessagesResponse,
  ListRoomsResponse,
  RequirementsEventDto,
  RoomDto,
  RoomEventDto,
} from "@suduo/cloud-contracts";
import { CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES } from "@suduo/cloud-contracts";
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
 * 需求看板接入 Lark X6（迁移 020，技术设计 4.4 / 6.1 / K7 / K21，需求 4.8、R18）：讨论里的改动提案。
 * 提出（只有这次任务的 Agent 所有者；只在外部讨论里；32KB 上限）；决定只追加、从不按状态拒绝，显示状态由记录推出；
 * 确认写入发系统消息（每条一条，类型 + 参数，英文兜底）；审计进这一行的 SuDuo 动态；推 room.change_proposal 与 external_item.changed(proposals)。
 */

let context: RoomsTestContext;
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
let events: RequirementsEventDto[];
let roomEvents: RoomEventDto[];

beforeEach(async () => {
  context = await setupRoomsTest({ name: "proposals" });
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

function inject(user: TestUser, method: "GET" | "POST", url: string, payload?: unknown) {
  return context.server.inject({
    method,
    url,
    headers: user.headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

async function json<T>(user: TestUser, method: "GET" | "POST", url: string, payload?: unknown, status = 200): Promise<T> {
  const response = await inject(user, method, url, payload);
  expect(response.statusCode, response.body).toBe(status);
  return response.json<T>();
}

interface Setup {
  projectId: string;
  item: ExternalItemDto;
  room: RoomDto;
  agent: AgentDto;
  run: AgentRunSummaryDto;
}

/** 外部讨论 + Alice 的 Codex 共享进来 + Bob @ 它，得到一次任务（Alice 的本机开始执行）。 */
async function externalRun(): Promise<Setup> {
  const project = await createProject(context, alice, "商城", [bob, carol]);
  const item = await json<ExternalItemDto>(
    alice,
    "POST",
    `/v2/projects/${project.id}/external-items`,
    {
      source: "lark",
      site: "lark",
      baseToken: "bascnPipeline01",
      tableId: "tblPipeline01",
      recordId: "recA",
      url: "https://example.larksuite.com/base/bascnPipeline01?table=tblPipeline01&record=recA",
      title: "注册流程简化",
    },
    201,
  );
  const room = await json<RoomDto>(bob, "POST", `/v2/external-items/${item.id}/rooms`, { name: "注册流程简化 讨论", memberIds: [alice.id, carol.id] }, 201);
  const agent = await registerAgent(context, alice);
  await openShare(context, alice, room.id, agent.id);
  const message = await sendMessage(context, bob, room.id, { body: "@Codex 把进展补上", mentions: [{ kind: "agent", id: agent.id }] });
  const run = message.runs[0]!;
  await json(alice, "POST", `/v2/agent-runs/${run.id}/start`);
  return { projectId: project.id, item, room, agent, run };
}

const appendProgress = {
  operation: "update",
  recordId: "recA",
  title: "注册流程简化",
  validated: true,
  fields: [{ fieldId: "fldProgress", name: "进展", mode: "append", value: "10/17 已接入验证码服务", text: "10/17 已接入验证码服务" }],
};

async function propose(setup: Setup, payload: Record<string, unknown> = appendProgress): Promise<ChangeProposalDto> {
  return json<ChangeProposalDto>(alice, "POST", `/v2/agent-runs/${setup.run.id}/change-proposals`, payload, 201);
}

async function decide(user: TestUser, proposal: ChangeProposalDto, payload: Record<string, unknown>): Promise<ChangeProposalDto> {
  return json<ChangeProposalDto>(user, "POST", `/v2/change-proposals/${proposal.id}/decisions`, payload);
}

async function audits(projectId: string, action: string) {
  const result = await context.pool.query<{ actor_id: string; resource_type: string; resource_id: string; external_item_id: string | null; requirement_id: string | null; after_json: Record<string, unknown> | null }>(
    "SELECT actor_id, resource_type, resource_id, external_item_id, requirement_id, after_json FROM audit_logs WHERE project_id = $1 AND action = $2 ORDER BY created_at, id",
    [projectId, action],
  );
  return result.rows;
}

const larkUser = { openId: "ou_bob", name: "Bob（Lark）" };

describe("提出改动提案", () => {
  it("房间任务提出：挂在讨论、任务与外部条目上；待确认；审计挂外部条目；推 room.change_proposal 与 external_item.changed(proposals)", async () => {
    const setup = await externalRun();
    events.length = 0;
    roomEvents.length = 0;
    const proposal = await propose(setup);
    expect(proposal).toMatchObject({
      roomId: setup.room.id,
      runId: setup.run.id,
      replyMessageId: null,
      externalItemId: setup.item.id,
      agent: { id: setup.agent.id, kind: "codex", owner: { id: alice.id } },
      operation: "update",
      recordId: "recA",
      title: "注册流程简化",
      validated: true,
      status: "pending",
      decisions: [],
      fields: [{ fieldId: "fldProgress", name: "进展", mode: "append", value: "10/17 已接入验证码服务", text: "10/17 已接入验证码服务" }],
    });
    expect(roomEvents).toEqual([expect.objectContaining({ type: "room.change_proposal", projectId: setup.projectId, roomId: setup.room.id, proposal })]);
    expect(events).toEqual([expect.objectContaining({ type: "external_item.changed", projectId: setup.projectId, externalItemId: setup.item.id, what: "proposals" })]);
    const created = await audits(setup.projectId, "change_proposal.created");
    expect(created).toEqual([
      expect.objectContaining({ actor_id: alice.id, resource_type: "change_proposal", resource_id: proposal.id, external_item_id: setup.item.id, requirement_id: null }),
    ]);
    expect(created[0]!.after_json).toMatchObject({ operation: "update", fields: ["进展"], validated: true, agent: { kind: "codex", ownerName: "Alice", deviceName: "MacBook Pro" } });

    // 未校验（所有者读不到字段）：按字段名收下，字段 id 为空；取值原样（数字、数组、对象都行，不被强转）。
    const unvalidated = await propose(setup, {
      operation: "create",
      recordId: "ignored-for-create",
      validated: false,
      fields: [
        { fieldId: null, name: "需求名", mode: "set", value: "新的一行", text: "新的一行" },
        { fieldId: null, name: "工时", mode: "set", value: 3, text: "3" },
        { fieldId: null, name: "模块", mode: "set", value: ["账号", "订单"], text: "账号, 订单" },
      ],
    });
    expect(unvalidated).toMatchObject({ operation: "create", recordId: null, validated: false, title: "" });
    expect(unvalidated.fields.map((field) => field.value)).toEqual(["新的一行", 3, ["账号", "订单"]]);
    // 删除：不带字段。
    expect(await propose(setup, { operation: "delete", recordId: "recA", validated: true, fields: [{ fieldId: null, name: "x", mode: "set", value: "y", text: "y" }] })).toMatchObject({
      operation: "delete",
      fields: [],
    });
  });

  it("只有这次任务的 Agent 所有者能提（不符 404）；不在外部讨论里 400；形状不对 400；超过 32KB 说明大小（400）", async () => {
    const setup = await externalRun();
    expect((await inject(bob, "POST", `/v2/agent-runs/${setup.run.id}/change-proposals`, appendProgress)).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/agent-runs/${MISSING}/change-proposals`, appendProgress)).statusCode).toBe(404);

    // 需求讨论里的任务：不是外部讨论。
    const requirement = await createRequirement(context, alice, setup.projectId, { title: "技术需求" });
    const requirementRoom = await json<RoomDto>(alice, "POST", `/v2/requirements/${requirement.id}/rooms`, { name: "需求讨论" }, 201);
    await openShare(context, alice, requirementRoom.id, setup.agent.id);
    const message = await sendMessage(context, bob, requirementRoom.id, { body: "@Codex 看看", mentions: [{ kind: "agent", id: setup.agent.id }] });
    const wrongRoom = await inject(alice, "POST", `/v2/agent-runs/${message.runs[0]!.id}/change-proposals`, appendProgress);
    expect(wrongRoom.statusCode).toBe(400);
    expect(wrongRoom.json<{ error: { code: string; details: { field: string } } }>().error).toMatchObject({ code: "VALIDATION_ERROR", details: { field: "runId" } });

    const bad = async (payload: Record<string, unknown>) => (await inject(alice, "POST", `/v2/agent-runs/${setup.run.id}/change-proposals`, payload)).statusCode;
    expect(await bad({ ...appendProgress, recordId: undefined })).toBe(400);
    expect(await bad({ ...appendProgress, fields: [] })).toBe(400);
    expect(await bad({ ...appendProgress, operation: "rename" })).toBe(400);
    expect(await bad({ ...appendProgress, fields: [{ fieldId: null, name: "进展", mode: "append", value: 3, text: "3" }] })).toBe(400);
    expect(await bad({ ...appendProgress, fields: [{ fieldId: null, name: "  ", mode: "set", value: "x", text: "x" }] })).toBe(400);

    const big = "长".repeat(4_000);
    const fields = Array.from({ length: 6 }, (_, index) => ({ fieldId: null, name: `字段${String(index)}`, mode: "set", value: big, text: big }));
    const tooLarge = await inject(alice, "POST", `/v2/agent-runs/${setup.run.id}/change-proposals`, { ...appendProgress, fields });
    expect(tooLarge.statusCode).toBe(400);
    expect(tooLarge.json<{ error: { details: { limit: number; sizeBytes: number } } }>().error.details.limit).toBe(CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES);
    // jsonb 会把数字展开（1e308 存成 309 位）：序列化后没超 32KB、库里超了兜底，也按参数错说明（不报 500）。
    const expanded = await inject(alice, "POST", `/v2/agent-runs/${setup.run.id}/change-proposals`, {
      ...appendProgress,
      fields: [{ fieldId: null, name: "工时", mode: "set", value: Array.from({ length: 300 }, () => 1e308), text: "x" }],
    });
    expect(expanded.statusCode, expanded.body).toBe(400);
    expect(expanded.json<{ error: { details: { limit: number } } }>().error.details.limit).toBe(CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES);
    // 同一个字段出现两次：说明（本机按字段名拼要写的内容，重名会互相覆盖）。
    expect(await bad({ ...appendProgress, fields: [appendProgress.fields[0], { ...appendProgress.fields[0], value: "再来一次", text: "再来一次" }] })).toBe(400);
    expect((await context.pool.query("SELECT 1 FROM room_change_proposals")).rowCount).toBe(0);
  });

  it("写库前去掉 NUL、换掉孤立的代理字符（字段名、文字、取值里的字符串与对象的键、标题、决定的说明与 Lark 账号）", async () => {
    const setup = await externalRun();
    const proposal = await propose(setup, {
      operation: "update",
      recordId: "recA",
      title: "注册\u0000流程\uD800",
      validated: false,
      fields: [{ fieldId: null, name: "进\u0000展", mode: "set", value: { "k\u0000": ["v\u0000", "\uDC00x"] }, text: "a\uD800b" }],
    });
    expect(proposal).toMatchObject({ title: "注册流程\uFFFD", fields: [{ name: "进展", value: { k: ["v", "\uFFFDx"] }, text: "a\uFFFDb" }] });
    const decided = await decide(bob, proposal, { decision: "failed", larkUser: { openId: "ou_\u0000bob", name: "Bob\uD800" }, result: { code: "other\u0000", message: "坏\u0000了", field: "进\u0000展" } });
    expect(decided.decisions[0]).toMatchObject({ larkUser: { openId: "ou_bob", name: "Bob\uFFFD" }, result: { code: "other", message: "坏了", field: "进展" } });
  });
});

describe("决定与显示状态（K7：只追加，从不按状态拒绝）", () => {
  it("已写入后有人点「不用了」：照样记下、显示仍是已写入；不用了之后仍可写入；失败之后再确认", async () => {
    const setup = await externalRun();
    const first = await propose(setup);
    const second = await propose(setup);
    const third = await propose(setup);

    const applied = await decide(bob, first, { decision: "applied", larkUser, result: { recordId: "recA" } });
    expect(applied).toMatchObject({ status: "applied", decisions: [{ decision: "applied", decidedBy: { id: bob.id }, larkUser, result: { recordId: "recA" } }] });
    const dismissedAfter = await decide(carol, first, { decision: "dismissed" });
    expect(dismissedAfter.status).toBe("applied");
    expect(dismissedAfter.decisions.map((entry) => [entry.decision, entry.decidedBy.id])).toEqual([
      ["applied", bob.id],
      ["dismissed", carol.id],
    ]);
    expect(dismissedAfter.decisions[1]).toMatchObject({ larkUser: null, result: null });

    expect((await decide(carol, second, { decision: "dismissed" })).status).toBe("dismissed");
    expect((await decide(bob, second, { decision: "applied", larkUser })).status).toBe("applied");

    const failed = await decide(bob, third, { decision: "failed", larkUser, result: { code: "permission", message: "没有编辑这张表的权限", field: "进展" } });
    expect(failed).toMatchObject({ status: "failed", decisions: [{ result: { code: "permission", message: "没有编辑这张表的权限", field: "进展" } }] });
    expect((await decide(alice, third, { decision: "applied", larkUser })).status).toBe("applied");

    const listed = await json<ListChangeProposalsResponse>(carol, "GET", `/v2/rooms/${setup.room.id}/change-proposals`);
    expect(listed.items.map((item) => [item.id, item.status, item.decisions.length])).toEqual([
      [first.id, "applied", 2],
      [second.id, "applied", 2],
      [third.id, "applied", 2],
    ]);
    expect(await json<ChangeProposalDto>(carol, "GET", `/v2/change-proposals/${third.id}`)).toMatchObject({ id: third.id, status: "applied" });
    expect((await inject(alice, "GET", `/v2/change-proposals/${MISSING}`)).statusCode).toBe(404);
    expect((await inject(alice, "GET", `/v2/rooms/${MISSING}/change-proposals`)).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/change-proposals/${MISSING}/decisions`, { decision: "dismissed" })).statusCode).toBe(404);
    expect((await inject(alice, "POST", `/v2/change-proposals/${first.id}/decisions`, { decision: "maybe" })).statusCode).toBe(400);

    // 审计：每条决定一条，挂外部条目。
    expect(await audits(setup.projectId, "change_proposal.applied")).toHaveLength(3);
    expect(await audits(setup.projectId, "change_proposal.dismissed")).toHaveLength(2);
    const failedAudit = await audits(setup.projectId, "change_proposal.failed");
    expect(failedAudit).toEqual([expect.objectContaining({ actor_id: bob.id, external_item_id: setup.item.id, resource_id: third.id })]);
    expect(failedAudit[0]!.after_json).toMatchObject({ larkUser, result: { code: "permission" }, fields: ["进展"] });
  });

  it("两个人同时确认写入：两条都记下、显示一个状态；系统消息每条 applied 一条", async () => {
    const setup = await externalRun();
    const proposal = await propose(setup);
    roomEvents.length = 0;
    events.length = 0;
    const [one, two] = await Promise.all([
      decide(bob, proposal, { decision: "applied", larkUser }),
      decide(carol, proposal, { decision: "applied", larkUser: { openId: "ou_carol", name: "Carol" } }),
    ]);
    expect([one.status, two.status]).toEqual(["applied", "applied"]);
    const final = await json<ChangeProposalDto>(alice, "GET", `/v2/change-proposals/${proposal.id}`);
    expect(final.decisions.map((entry) => entry.decision)).toEqual(["applied", "applied"]);
    const thread = await json<ListRoomMessagesResponse>(alice, "GET", `/v2/rooms/${setup.room.id}/messages?threadRootId=${setup.run.threadRootId}`);
    const system = thread.items.filter((message) => message.authorKind === "system");
    expect(system).toHaveLength(2);
    expect(roomEvents.filter((event) => event.type === "room.message")).toHaveLength(2);
    expect(roomEvents.filter((event) => event.type === "room.change_proposal")).toHaveLength(2);
    expect(events.filter((event) => event.type === "external_item.changed" && event.what === "proposals")).toHaveLength(2);
  });

  it("系统消息：发在任务所在的话题里，类型 + 参数，英文兜底正文；不算未读；房间最后一条带类型；不用了 / 失败不发", async () => {
    const setup = await externalRun();
    const proposal = await propose(setup);
    await decide(carol, proposal, { decision: "dismissed" });
    await decide(bob, proposal, { decision: "failed", larkUser, result: { code: "permission" } });
    let thread = await json<ListRoomMessagesResponse>(alice, "GET", `/v2/rooms/${setup.room.id}/messages?threadRootId=${setup.run.threadRootId}`);
    expect(thread.items.filter((message) => message.authorKind === "system")).toEqual([]);
    const before = (await json<ListRoomsResponse>(carol, "GET", `/v2/external-items/${setup.item.id}/rooms`)).items[0]!;

    roomEvents.length = 0;
    await decide(bob, proposal, { decision: "applied", larkUser, result: { recordId: "recA" } });
    thread = await json<ListRoomMessagesResponse>(alice, "GET", `/v2/rooms/${setup.room.id}/messages?threadRootId=${setup.run.threadRootId}`);
    const system = thread.items.find((message) => message.authorKind === "system")!;
    expect(system).toMatchObject({
      threadRootId: setup.run.threadRootId,
      author: { id: bob.id },
      agent: null,
      body: "Bob wrote to Lark · 进展",
      system: { kind: "change_proposal_applied", params: { proposalId: proposal.id, actorName: "Bob", larkUserName: "Bob（Lark）", operation: "update", fields: ["进展"] } },
    });
    const pushed = roomEvents.find((event) => event.type === "room.message");
    expect(pushed?.message).toMatchObject({ id: system.id, system: { kind: "change_proposal_applied" } });
    // 普通消息不带 system。
    expect(thread.items.find((message) => message.authorKind === "user")).not.toHaveProperty("system");

    const after = (await json<ListRoomsResponse>(carol, "GET", `/v2/external-items/${setup.item.id}/rooms`)).items[0]!;
    expect(after.viewer.unreadCount).toBe(before.viewer.unreadCount);
    expect(after.lastMessage).toMatchObject({ authorKind: "system", authorName: "System", system: { kind: "change_proposal_applied", params: { actorName: "Bob" } } });
    const counts = await json<{ items: ExternalItemDto[] }>(carol, "GET", `/v2/projects/${setup.projectId}/external-items?counts=1`);
    expect(counts.items[0]!.unreadCount).toBe(before.viewer.unreadCount);
  });

  it("提案卡挂在任务的回答下：任务完成后列表里带回答消息 id", async () => {
    const setup = await externalRun();
    const proposal = await propose(setup);
    expect(proposal.replyMessageId).toBeNull();
    const completed = await json<AgentRunSummaryDto>(alice, "POST", `/v2/agent-runs/${setup.run.id}/complete`, { replyBody: "已提出改动提案。", summary: "已提出改动提案。", events: [] });
    const listed = await json<ListChangeProposalsResponse>(bob, "GET", `/v2/rooms/${setup.room.id}/change-proposals`);
    expect(listed.items[0]).toMatchObject({ id: proposal.id, replyMessageId: completed.replyMessageId });
    // 任务完成之后晚到的提案照样收下（不按任务状态拒绝）。
    expect(await propose(setup)).toMatchObject({ replyMessageId: completed.replyMessageId });
  });
});

describe("SuDuo 动态", () => {
  it("外部条目的动态里有改动提案：谁通过哪个 Agent 提出、谁确认写入（Lark 账号）/ 不用了、写入失败的原因", async () => {
    const setup = await externalRun();
    const proposal = await propose(setup);
    await decide(bob, proposal, { decision: "failed", larkUser, result: { code: "record_not_found", message: "这一行找不到了" } });
    await decide(bob, proposal, { decision: "applied", larkUser });
    await decide(carol, proposal, { decision: "dismissed" });
    const activity = await json<ListExternalItemActivityResponse>(carol, "GET", `/v2/external-items/${setup.item.id}/activity`);
    const entries = activity.items.filter((entry) => entry.action.startsWith("change_proposal."));
    expect(entries.map((entry) => [entry.action, entry.actor.displayName])).toEqual([
      ["change_proposal.dismissed", "Carol"],
      ["change_proposal.applied", "Bob"],
      ["change_proposal.failed", "Bob"],
      ["change_proposal.created", "Alice"],
    ]);
    expect(entries.every((entry) => entry.resourceType === "change_proposal" && entry.resourceId === proposal.id && entry.write === null)).toBe(true);
    expect(entries[3]!.proposal).toEqual({
      proposalId: proposal.id,
      roomId: setup.room.id,
      operation: "update",
      title: "注册流程简化",
      fields: ["进展"],
      agent: { kind: "codex", ownerName: "Alice", deviceName: "MacBook Pro" },
      larkUser: null,
      code: null,
      message: null,
      validated: true,
    });
    expect(entries[2]!.proposal).toMatchObject({ larkUser, code: "record_not_found", message: "这一行找不到了", agent: null, title: "注册流程简化" });
    expect(entries[1]!.proposal).toMatchObject({ larkUser, code: null });
    expect(entries[0]!.proposal).toMatchObject({ larkUser: null });
    // 写入记录照旧（不带 proposal）。
    expect(activity.items.find((entry) => entry.action === "external_item.created")).toMatchObject({ proposal: null });
  });
});

describe("数据库约束", () => {
  it("新建才没有行 id；决定只收三种；提案大小有兜底上限", async () => {
    const setup = await externalRun();
    const insert = (operation: string, recordId: string | null, payload = "[]") =>
      context.pool.query(
        `INSERT INTO room_change_proposals (id, room_id, run_id, external_item_id, proposed_by_agent_id, operation, record_id, payload, validated)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, true)`,
        [randomUUID(), setup.room.id, setup.run.id, setup.item.id, setup.agent.id, operation, recordId, payload],
      );
    await expect(insert("create", "recA")).rejects.toMatchObject({ constraint: "room_change_proposals_record_shape" });
    await expect(insert("update", null)).rejects.toMatchObject({ constraint: "room_change_proposals_record_shape" });
    await expect(insert("rename", "recA")).rejects.toMatchObject({ constraint: "room_change_proposals_operation_fixed" });
    await expect(insert("update", "recA", JSON.stringify(["x".repeat(70_000)]))).rejects.toMatchObject({ constraint: "room_change_proposals_payload_size" });
    const proposal = await propose(setup);
    await expect(
      context.pool.query("INSERT INTO room_change_proposal_decisions (id, proposal_id, decision, decided_by) VALUES ($1, $2, 'maybe', $3)", [randomUUID(), proposal.id, bob.id]),
    ).rejects.toMatchObject({ constraint: "room_change_proposal_decisions_decision_fixed" });
  });
});
