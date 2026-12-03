import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AgentDto,
  AgentRunSummaryDto,
  AgentShareDto,
  ChangeProposalDto,
  ExternalItemDto,
  GetProjectExternalBoardResponse,
  ListAgentRunsResponse,
  ListAgentsResponse,
  ListChangeProposalsResponse,
  ListExternalItemActivityResponse,
  ListExternalItemsResponse,
  ListRoomMembersResponse,
  ListRoomMessagesResponse,
  ListRoomsResponse,
  ListSessionSharesResponse,
  ProjectExternalBoardDto,
  PublishRoomShareCardResponse,
  RequirementsHealthDto,
  RoomDto,
  RoomMessageDto,
  RoomShareCardDto,
  RoomViewerStateDto,
  SessionShareDto,
  StartAgentRunResponse,
} from "@suduo/cloud-contracts";
import {
  GATE_C_FIXTURE_HUMAN_TEXTS,
  GATE_C_FIXTURE_IDS,
  startRequirementsServiceFixture,
  type RequirementsServiceFixture,
} from "./requirements-service-fixture.js";
import { containsCjk } from "./untranslated-audit.js";

let fixture: RequirementsServiceFixture;

beforeAll(async () => {
  fixture = await startRequirementsServiceFixture();
});

afterAll(async () => {
  await fixture.close();
});

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(fixture.origin + path, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as T };
}

const room = `/v2/rooms/${GATE_C_FIXTURE_IDS.projectRoom}`;

describe("gate-c 夹具：项目讨论房间（英文冒烟用）", () => {
  it("项目下只有默认房间，名称跟随项目，预置消息已读", async () => {
    const list = await call<ListRoomsResponse>("GET", `/v2/projects/${GATE_C_FIXTURE_IDS.project}/rooms`);
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    const [projectRoom] = list.body.items;
    expect(projectRoom).toMatchObject({ id: GATE_C_FIXTURE_IDS.projectRoom, kind: "project_default", name: "Gate C 远程项目" });
    expect(projectRoom?.viewer.unreadCount).toBe(0);
    const detail = await call<RoomDto>("GET", room);
    expect(detail.body.id).toBe(GATE_C_FIXTURE_IDS.projectRoom);
    const members = await call<ListRoomMembersResponse>("GET", `${room}/members`);
    expect(members.body.items).toHaveLength(2);
  });

  it("需求下没有讨论，Agent / 共享都是空列表，别的房间 404", async () => {
    const requirementRooms = await call<ListRoomsResponse>("GET", `/v2/requirements/${GATE_C_FIXTURE_IDS.reqDraft1}/rooms`);
    expect(requirementRooms).toEqual({ status: 200, body: { items: [] } });
    expect((await call<ListAgentsResponse>("GET", "/v2/agents")).body).toEqual({ items: [] });
    expect((await call("GET", `${room}/shares`)).body).toEqual({ items: [] });
    expect((await call("GET", `${room}/share-requests`)).body).toEqual({ items: [] });
    expect((await call("GET", "/v2/rooms/10000000-0000-4000-8000-000000000999")).status).toBe(404);
  });

  it("发消息：201 返回新消息并进消息流；同一 clientId 重试返回已有那条（不拒绝）", async () => {
    const sent = await call<RoomMessageDto>("POST", `${room}/messages`, { clientId: "c-1", body: "Hello" });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ seq: 2, body: "Hello", authorKind: "user", threadRootId: null });
    const retried = await call<RoomMessageDto>("POST", `${room}/messages`, { clientId: "c-1", body: "Hello" });
    expect(retried.status).toBe(200);
    expect(retried.body.id).toBe(sent.body.id);

    const latest = await call<ListRoomMessagesResponse>("GET", `${room}/messages?limit=50`);
    expect(latest.body.items.map((item) => item.seq)).toEqual([1, 2]);
    expect(latest.body).toMatchObject({ hasMoreBefore: false, hasMoreAfter: false, lastSeq: 2 });
    const after = await call<ListRoomMessagesResponse>("GET", `${room}/messages?after=1&limit=50`);
    expect(after.body.items.map((item) => item.body)).toEqual(["Hello"]);
    const older = await call<ListRoomMessagesResponse>("GET", `${room}/messages?before=2&limit=1`);
    expect(older.body.items.map((item) => item.seq)).toEqual([1]);
    expect(fixture.roomMessageBodies()).toContain("Hello");

    const reply = await call<RoomMessageDto>("POST", `${room}/messages`, {
      clientId: "c-2",
      body: "Reply",
      threadRootId: sent.body.id,
      mentions: [{ kind: "all" }, { kind: "user", id: GATE_C_FIXTURE_IDS.userTeammate }],
    });
    expect(reply.status).toBe(201);
    expect(reply.body.mentions.map((mention) => mention.label)).toEqual(["everyone", "Gate C 同事"]);
    const thread = await call<ListRoomMessagesResponse>("GET", `${room}/messages?threadRootId=${sent.body.id}`);
    expect(thread.body.items.map((item) => item.body)).toEqual(["Hello", "Reply"]);
    const main = await call<ListRoomMessagesResponse>("GET", `${room}/messages`);
    expect(main.body.items.find((item) => item.id === sent.body.id)?.thread?.replyCount).toBe(1);
    const found = await call<ListRoomMessagesResponse>("GET", `${room}/messages/search?q=reply`);
    expect(found.body.items.map((item) => item.body)).toEqual(["Reply"]);
  });

  it("参数不合法按 400：空正文、带文件、@ 不存在的人", async () => {
    expect((await call("POST", `${room}/messages`, { clientId: "c-3", body: " " })).status).toBe(400);
    expect((await call("POST", `${room}/messages`, { clientId: "c-4", body: "x", fileIds: ["f"] })).status).toBe(400);
    expect(
      (await call("POST", `${room}/messages`, { clientId: "c-5", body: "x", mentions: [{ kind: "agent", id: "a" }] })).status,
    ).toBe(400);
    expect((await call("GET", `${room}/messages?limit=-1`)).status).toBe(400);
  });

  it("记已读只前进，返回「我的视角」", async () => {
    const read = await call<RoomViewerStateDto>("POST", `${room}/read`, { upToSeq: 0 });
    expect(read.status).toBe(200);
    expect(read.body.lastReadSeq).toBeGreaterThanOrEqual(1);
    expect(read.body.unreadCount).toBe(0);
  });
});

describe("gate-c 夹具：人写内容与报错", () => {
  it("导出的人写内容含项目名、人名、需求标题、材料、评论与讨论消息", () => {
    expect(GATE_C_FIXTURE_HUMAN_TEXTS).toEqual(
      expect.arrayContaining(["Gate C 远程项目", "Gate C 用户", "Gate C 同事", "看板草稿一", "发布材料.txt"]),
    );
  });

  it("报错正文与远程服务一样是英文", async () => {
    const missing = await call<{ error: { message: string } }>("GET", "/v2/nothing-here");
    expect(missing.status).toBe(404);
    expect(containsCjk(missing.body.error.message)).toBe(false);
  });
});

describe("gate-c 夹具：外部看板、Agent 与改动提案（lark-board 步骤用）", () => {
  const project = `/v2/projects/${GATE_C_FIXTURE_IDS.project}`;
  const board = {
    source: "lark",
    site: "lark",
    baseToken: "bascnTest",
    tableId: "tblTest",
    viewId: null,
    url: "https://x.larksuite.com/base/bascnTest?table=tblTest",
    tableName: "Table",
    fieldMapping: { title: "fldTitle", column: "fldStage", priority: null, assignee: null, tags: [], links: [], sections: ["fldProgress"] },
  };
  const item = { source: "lark", site: "lark", baseToken: "bascnTest", tableId: "tblTest", recordId: "recA", url: "https://x.larksuite.com/record/recA", title: "Row A" };

  it("打开之前：健康检查不声明 external_board_v1，外部看板与 Agent 登记都是 404（与改动前一样）", async () => {
    const health = await call<RequirementsHealthDto>("GET", "/v2/health");
    expect(health.body.features).not.toContain("external_board_v1");
    expect((await call("GET", `${project}/external-board`)).status).toBe(404);
    expect((await call("POST", "/v2/agents", { deviceKey: "d", deviceName: "Mac" })).status).toBe(404);
  });

  it("接入看板、合并外部条目（LK 编号）、建外部讨论；项目房间列表缺省不含外部讨论", async () => {
    fixture.enableExternalBoard();
    expect((await call<RequirementsHealthDto>("GET", "/v2/health")).body.features).toContain("external_board_v1");
    expect((await call<GetProjectExternalBoardResponse>("GET", `${project}/external-board`)).body).toEqual({ board: null, knownTables: [] });
    const saved = await call<ProjectExternalBoardDto>("PUT", `${project}/external-board`, board);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ projectId: GATE_C_FIXTURE_IDS.project, tableId: "tblTest", fieldMapping: board.fieldMapping });
    expect((await call<GetProjectExternalBoardResponse>("GET", `${project}/external-board`)).body.knownTables).toEqual([{ baseToken: "bascnTest", tableId: "tblTest" }]);
    expect((await call("PUT", `${project}/external-board`, { ...board, fieldMapping: {} })).status).toBe(400);

    const created = await call<ExternalItemDto>("POST", `${project}/external-items`, item);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ number: 1, recordId: "recA", titleSnapshot: "Row A" });
    const again = await call<ExternalItemDto>("POST", `${project}/external-items`, { ...item, title: "" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: created.body.id, number: 1, titleSnapshot: "Row A" });

    const room = await call<RoomDto>("POST", `/v2/external-items/${created.body.id}/rooms`, { name: "Row A room" });
    expect(room.status).toBe(201);
    expect(room.body).toMatchObject({ kind: "external", name: "Row A room", requirement: null, memberCount: 1 });
    expect(room.body.externalItem).toMatchObject({ id: created.body.id, number: 1, recordId: "recA", baseToken: "bascnTest" });
    expect((await call<ListRoomsResponse>("GET", `${project}/rooms`)).body.items.map((item) => item.kind)).toEqual(["project_default"]);
    expect((await call<ListRoomsResponse>("GET", `${project}/rooms?targets=all`)).body.items.map((item) => item.kind)).toEqual(["project_default", "external"]);
    const counted = await call<ListExternalItemsResponse>("GET", `${project}/external-items?counts=1`);
    expect(counted.body.items[0]).toMatchObject({ roomCount: 1, unreadCount: 0 });
  });

  it("Agent 登记、共享、@ 建任务并推送房间事件；所有者回写、提出提案；确认写入发系统消息并记进 SuDuo 动态", async () => {
    const items = await call<ListExternalItemsResponse>("GET", `${project}/external-items`);
    const itemId = items.body.items[0]!.id;
    const roomId = (await call<ListRoomsResponse>("GET", `/v2/external-items/${itemId}/rooms`)).body.items[0]!.id;
    const agent = await call<AgentDto>("POST", "/v2/agents", { deviceKey: "device-1", deviceName: "Mac", kind: "codex" });
    expect(agent.status).toBe(201);
    expect((await call<AgentDto>("POST", "/v2/agents", { deviceKey: "device-1", deviceName: "Mac", kind: "codex" })).body.id).toBe(agent.body.id);
    expect((await call<ListAgentsResponse>("GET", "/v2/agents")).body.items).toHaveLength(1);

    // 没共享时 @ 它：离线（not_shared），不派到本机。
    const unshared = await call<RoomMessageDto>("POST", `/v2/rooms/${roomId}/messages`, {
      clientId: "lark-1",
      body: "hi",
      mentions: [{ kind: "agent", id: agent.body.id }],
    });
    expect(unshared.body.runs[0]).toMatchObject({ status: "offline", reasonCode: "not_shared" });

    const share = await call<AgentShareDto>("POST", `/v2/rooms/${roomId}/shares`, { agentId: agent.body.id, duration: "until_closed" });
    expect(share.status).toBe(201);
    expect(share.body.agent.activeShareCount).toBe(1);

    const events = await openEvents();
    try {
      const trigger = await call<RoomMessageDto>("POST", `/v2/rooms/${roomId}/messages`, {
        clientId: "lark-2",
        body: "propose please",
        mentions: [{ kind: "agent", id: agent.body.id }],
      });
      const run = trigger.body.runs[0]!;
      expect(run).toMatchObject({ status: "queued", threadRootId: trigger.body.id });
      await events.waitFor((frame) => frame.startsWith("event: room") && frame.includes('"type":"room.run"') && frame.includes(run.id));

      const queued = await call<ListAgentRunsResponse>("GET", `/v2/agent-runs?agentId=${agent.body.id}&status=queued`);
      expect(queued.body.items.map((item) => item.id)).toEqual([run.id]);
      const started = await call<StartAgentRunResponse>("POST", `/v2/agent-runs/${run.id}/start`);
      expect(started.body).toMatchObject({ started: true, run: { status: "running" } });
      expect((await call<StartAgentRunResponse>("POST", `/v2/agent-runs/${run.id}/start`)).body.started).toBe(false);

      const proposal = await call<ChangeProposalDto>("POST", `/v2/agent-runs/${run.id}/change-proposals`, {
        operation: "update",
        recordId: "recA",
        title: "Row A",
        fields: [{ fieldId: "fldProgress", name: "Progress", mode: "append", value: "done", text: "done" }],
        validated: true,
      });
      expect(proposal.status).toBe(201);
      expect(proposal.body).toMatchObject({ status: "pending", externalItemId: itemId, replyMessageId: null, decisions: [] });
      expect((await call("POST", `/v2/agent-runs/${run.id}/change-proposals`, { operation: "update", recordId: "recA", fields: [], validated: true })).status).toBe(400);

      const completed = await call<AgentRunSummaryDto>("POST", `/v2/agent-runs/${run.id}/complete`, { replyBody: "Proposed.", summary: "Proposed.", events: [] });
      expect(completed.body).toMatchObject({ status: "completed", summary: "Proposed." });
      const listed = await call<ListChangeProposalsResponse>("GET", `/v2/rooms/${roomId}/change-proposals`);
      expect(listed.body.items[0]!.replyMessageId).toBe(completed.body.replyMessageId);

      const dismissed = await call<ChangeProposalDto>("POST", `/v2/change-proposals/${proposal.body.id}/decisions`, { decision: "dismissed" });
      expect(dismissed.body.status).toBe("dismissed");
      // 不按状态拒绝（K7）：不用了之后照样可以确认写入；有一次已写入就是已写入。
      const applied = await call<ChangeProposalDto>("POST", `/v2/change-proposals/${proposal.body.id}/decisions`, {
        decision: "applied",
        larkUser: { openId: "ou_1", name: "Lark User" },
        result: { recordId: "recA" },
      });
      expect(applied.body).toMatchObject({ status: "applied", decisions: [{ decision: "dismissed" }, { decision: "applied", larkUser: { name: "Lark User" } }] });
      await events.waitFor((frame) => frame.includes('"type":"room.change_proposal"') && frame.includes('"status":"applied"'));
      await events.waitFor((frame) => frame.startsWith("data:") && frame.includes('"type":"external_item.changed"') && frame.includes('"what":"proposals"'));

      const thread = await call<ListRoomMessagesResponse>("GET", `/v2/rooms/${roomId}/messages?threadRootId=${trigger.body.id}`);
      expect(thread.body.items.map((message) => message.authorKind)).toEqual(["user", "agent", "system"]);
      expect(thread.body.items[2]).toMatchObject({ system: { kind: "change_proposal_applied", params: { operation: "update", fields: ["Progress"] } } });
      // 系统消息不计未读（夹具只有一个账号：自己的 Agent 的回答也不算）。
      expect((await call<RoomDto>("GET", `/v2/rooms/${roomId}`)).body.viewer.unreadCount).toBe(0);

      const write = await call("POST", `/v2/external-items/${itemId}/writes`, {
        operation: "update",
        recordId: "recA",
        fields: [{ name: "Progress", value: "done" }],
        larkUser: { openId: "ou_1", name: "Lark User" },
        origin: { kind: "proposal", ref: proposal.body.id },
      });
      expect(write.status).toBe(201);
      const activity = await call<ListExternalItemActivityResponse>("GET", `/v2/external-items/${itemId}/activity`);
      expect(activity.body.items.map((entry) => entry.action)).toEqual([
        "external_item.written",
        "change_proposal.applied",
        "change_proposal.dismissed",
        "change_proposal.created",
        "external_item.created",
      ]);
      expect(activity.body.items[1]!.proposal).toMatchObject({ fields: ["Progress"], larkUser: { name: "Lark User" } });
    } finally {
      events.close();
    }
  });
});

/** 订阅假云端的 /v2/events，按帧等待（帧之间以空行分隔）。 */
async function openEvents(): Promise<{ waitFor(match: (frame: string) => boolean): Promise<void>; close(): void }> {
  const abort = new AbortController();
  const response = await fetch(fixture.origin + "/v2/events", { signal: abort.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: string[] = [];
  let buffer = "";
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index !== -1) {
        frames.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf("\n\n");
      }
    }
  })();
  return {
    async waitFor(match) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (frames.some(match)) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`没等到推送：${frames.join(" | ").slice(0, 2000)}`);
    },
    close() {
      abort.abort();
      void pump;
    },
  };
}

describe("gate-c 夹具：项目成员（项目成员与角色 M2）", () => {
  const members = `/v2/projects/${GATE_C_FIXTURE_IDS.project}/members`;
  it("项目带我的角色；名单是我（管理员）与同事；加新同事 201、改角色 200、移出 204；最后一位管理员 409；变动记录只在 resourceType=project_member 时返回", async () => {
    const projects = await call<{ items: Array<{ myRole?: string }> }>("GET", "/v2/projects");
    expect(projects.body.items[0]?.myRole).toBe("admin");
    const list = await call<{ items: Array<{ userId: string; role: string }> }>("GET", members);
    expect(list.body.items.map((item) => [item.userId, item.role])).toEqual([
      [GATE_C_FIXTURE_IDS.userMe, "admin"],
      [GATE_C_FIXTURE_IDS.userTeammate, "member"],
    ]);
    const users = await call<{ items: Array<{ id: string }> }>("GET", "/v2/users");
    expect(users.body.items.map((user) => user.id)).toContain(GATE_C_FIXTURE_IDS.userNewcomer);
    expect((users.body.items as Array<{ id: string; loginName?: string }>).find((user) => user.id === GATE_C_FIXTURE_IDS.userNewcomer)?.loginName).toBe("gate-c-newcomer");
    expect((await call("POST", members, { userId: GATE_C_FIXTURE_IDS.userNewcomer, role: "member" })).status).toBe(201);
    expect((await call("PATCH", `${members}/${GATE_C_FIXTURE_IDS.userNewcomer}`, { role: "admin" })).body).toMatchObject({ role: "admin" });
    const removed = await fetch(`${fixture.origin}${members}/${GATE_C_FIXTURE_IDS.userNewcomer}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    const last = await call<{ error: { code: string } }>("PATCH", `${members}/${GATE_C_FIXTURE_IDS.userMe}`, { role: "member" });
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe("PROJECT_LAST_ADMIN");
    const audit = await call<{ items: Array<{ action: string }> }>("GET", `/v2/audit?projectId=${GATE_C_FIXTURE_IDS.project}&resourceType=project_member`);
    expect(audit.body.items.map((entry) => entry.action)).toEqual(["project_member.removed", "project_member.role_changed", "project_member.added"]);
    const ordinary = await call<{ items: Array<{ action: string }> }>("GET", `/v2/audit?projectId=${GATE_C_FIXTURE_IDS.project}`);
    expect(ordinary.body.items.every((entry) => !entry.action.startsWith("project_member."))).toBe(true);
  });
});

describe("gate-c 夹具：团队运维账号（O3）", () => {
  const accounts = `/v2/projects/${GATE_C_FIXTURE_IDS.project}/ops-accounts`;
  const usage = `/v2/projects/${GATE_C_FIXTURE_IDS.project}/ops-usage`;
  it("登记 → 分配（跳过非成员）→ 取凭据先记一条 → 使用记录有查看密码与查看统计 → 删除后列表为空、记录保留；传输是 HTTPS", async () => {
    expect((await call("GET", "/v2/ops/transport")).body).toEqual({ secure: true, allowHttp: false });
    expect((await call<{ items: unknown[] }>("GET", accounts)).body.items).toEqual([]);
    const created = await call<{ id: string; secretSet: boolean; secretVersion: number; assignees: unknown[] }>("POST", accounts, {
      kind: "mysql",
      name: "订单库-测试",
      environment: "test",
      connection: { host: "10.0.2.20", port: 3306, username: "dev", database: "order", tls: "off" },
      secret: { password: "pw-1" },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ secretSet: true, secretVersion: 1, assignees: [] });
    expect(JSON.stringify(created.body)).not.toContain("pw-1");
    // 连接信息里混进不认得的字段（比如密码）：参数错误，不明文存下。
    expect((await call("POST", accounts, { kind: "mysql", name: "x", environment: "dev", connection: { host: "h", port: 1, username: "u", tls: "off", password: "p" } })).status).toBe(400);

    const assigned = await call<{ skippedUserIds: string[]; assignees: Array<{ user: { id: string } }> }>("PUT", `/v2/ops-accounts/${created.body.id}/assignments`, {
      userIds: [GATE_C_FIXTURE_IDS.userTeammate, GATE_C_FIXTURE_IDS.userNewcomer],
    });
    expect(assigned.body.skippedUserIds).toEqual([GATE_C_FIXTURE_IDS.userNewcomer]);
    expect(assigned.body.assignees.map((item) => item.user.id)).toEqual([GATE_C_FIXTURE_IDS.userTeammate]);

    const credential = await call<{ usageId: string; secret: { password: string } }>("POST", `/v2/ops-accounts/${created.body.id}/credential`, { purpose: "reveal" });
    expect(credential.body.secret).toEqual({ password: "pw-1" });
    const records = await call<{ items: Array<{ id: string; action: string; status: string; user: { id: string } }>; nextCursor: string | null }>("GET", `${usage}?accountId=${created.body.id}`);
    expect(records.body.items.map((item) => [item.id, item.action, item.status, item.user.id])).toEqual([[credential.body.usageId, "reveal", "succeeded", GATE_C_FIXTURE_IDS.userMe]]);
    const listed = await call<{ items: Array<{ assignees: Array<{ revealCount: number }> }> }>("GET", accounts);
    expect(listed.body.items[0]?.assignees[0]?.revealCount).toBe(0);

    // 填回同一个凭据：不升版本；换个凭据才升。
    expect((await call<{ secretVersion: number }>("PATCH", `/v2/ops-accounts/${created.body.id}`, { secret: { password: "pw-1" } })).body.secretVersion).toBe(1);
    expect((await call<{ secretVersion: number }>("PATCH", `/v2/ops-accounts/${created.body.id}`, { secret: { password: "pw-2" } })).body.secretVersion).toBe(2);
    const ssh = await call<{ id: string }>("POST", accounts, {
      kind: "ssh",
      name: "应用服务器",
      environment: "prod",
      connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "password" },
      secret: { password: "ssh-pw" },
    });
    // 已有凭据时换认证方式不带新凭据：400（与云端一致）。
    expect((await call("PATCH", `/v2/ops-accounts/${ssh.body.id}`, { connection: { host: "10.0.1.30", port: 22, username: "deploy", auth: "privateKey" } })).status).toBe(400);
    expect((await fetch(`${fixture.origin}/v2/ops-accounts/${ssh.body.id}`, { method: "DELETE" })).status).toBe(204);

    const removed = await fetch(`${fixture.origin}/v2/ops-accounts/${created.body.id}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    expect((await call<{ items: unknown[] }>("GET", accounts)).body.items).toEqual([]);
    expect(fixture.opsAccountCount()).toBe(0);
    const kept = await call<{ items: Array<{ account: { deleted: boolean } }> }>("GET", usage);
    expect(kept.body.items[0]?.account.deleted).toBe(true);
    expect((await call<{ error: { code: string } }>("POST", `/v2/ops-accounts/${created.body.id}/credential`, { purpose: "reveal" })).body.error.code).toBe("OPS_ACCOUNT_NOT_FOUND");
  });
});

describe("gate-c 夹具：讨论与会话互通（共享会话、@ 会话、单条消息、分享卡片）", () => {
  it("开关控制 /v2/health 功能标志与路由可用性；关闭后还原", async () => {
    const healthOff = await call<RequirementsHealthDto>("GET", "/v2/health");
    expect(healthOff.body.features).not.toContain("session_shares_v1");
    expect(healthOff.body.features).not.toContain("room_share_cards_v1");
    expect((await call("GET", `${room}/session-shares`)).status).toBe(404);
    expect((await call("POST", `${room}/share-cards`, {})).status).toBe(404);

    fixture.enableRoomSessionBridge();
    try {
      const healthOn = await call<RequirementsHealthDto>("GET", "/v2/health");
      expect(healthOn.body.features).toContain("session_shares_v1");
      expect(healthOn.body.features).toContain("room_share_cards_v1");
      expect((await call<ListSessionSharesResponse>("GET", `${room}/session-shares`)).status).toBe(200);
    } finally {
      fixture.disableRoomSessionBridge();
    }

    const healthRestored = await call<RequirementsHealthDto>("GET", "/v2/health");
    expect(healthRestored.body.features).not.toContain("session_shares_v1");
    expect(healthRestored.body.features).not.toContain("room_share_cards_v1");
    expect((await call("GET", `${room}/session-shares`)).status).toBe(404);
  });

  it("共享会话：合并、列表可见性、修改、@ 会话建任务与回帖、关闭停任务、单条消息与分享卡片全链路", async () => {
    fixture.enableRoomSessionBridge();
    const events = await openEvents();
    try {
      const agent = await call<AgentDto>("POST", "/v2/agents", { deviceKey: "bridge-dev-1", deviceName: "Mac", kind: "opencode" });
      expect(agent.status).toBe(201);

      // 1. 开启 listed=true 与 listed=false 两个共享；按 (owner, clientKey) 合并。
      const opened = await call<SessionShareDto>("POST", `${room}/session-shares`, {
        agentId: agent.body.id,
        clientKey: "local-share-1",
        name: "导出会话",
        listed: true,
        duration: "until_closed",
      });
      expect(opened.status).toBe(201);
      expect(opened.body).toMatchObject({ roomId: GATE_C_FIXTURE_IDS.projectRoom, name: "导出会话", listed: true, closedAt: null });
      await events.waitFor((frame) => frame.startsWith("event: room") && frame.includes('"type":"room.session_shares"') && frame.includes(opened.body.id));

      const merged = await call<SessionShareDto>("POST", `${room}/session-shares`, {
        agentId: agent.body.id,
        clientKey: "local-share-1",
        name: "导出会话-更新",
        listed: true,
        duration: "two_hours",
      });
      expect(merged.status).toBe(200);
      expect(merged.body.id).toBe(opened.body.id);
      expect(merged.body.name).toBe("导出会话-更新");
      expect(merged.body.expiresAt).not.toBeNull();

      const unlisted = await call<SessionShareDto>("POST", `${room}/session-shares`, {
        agentId: agent.body.id,
        clientKey: "local-share-2",
        name: "私下一次性会话",
        listed: false,
        duration: "until_closed",
      });
      expect(unlisted.status).toBe(201);

      // 列表：主人看到两条，别人只看到 listed=true 的一条。
      const mineList = await call<ListSessionSharesResponse>("GET", `${room}/session-shares`);
      expect(mineList.body.items.map((item) => item.id)).toEqual([opened.body.id, unlisted.body.id]);
      const otherResponse = await fetch(`${fixture.origin}${room}/session-shares`, {
        headers: { "x-fixture-user-id": GATE_C_FIXTURE_IDS.userTeammate },
      });
      const otherList = (await otherResponse.json()) as ListSessionSharesResponse;
      expect(otherList.items.map((item) => item.id)).toEqual([opened.body.id]);

      // PATCH 修改名字与时长。
      const patched = await call<SessionShareDto>("PATCH", `/v2/session-shares/${opened.body.id}`, {
        name: "订单导出会话",
        duration: "until_closed",
      });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({ id: opened.body.id, name: "订单导出会话", expiresAt: null });

      // 2. 在讨论里 @ 共享会话 → 建带 sessionShare 的任务 → start / complete 后回帖带 sessionShare。
      const triggered = await call<RoomMessageDto>("POST", `${room}/messages`, {
        clientId: "bridge-msg-1",
        body: "@订单导出会话 讨论这边收到了",
        mentions: [{ kind: "session", id: opened.body.id }],
      });
      expect(triggered.status).toBe(201);
      expect(triggered.body.mentions[0]).toMatchObject({ kind: "session", id: opened.body.id });
      const run = triggered.body.runs[0]!;
      expect(run).toMatchObject({ status: "queued", sessionShare: { id: opened.body.id, name: "订单导出会话" } });

      // 单条消息接口。
      const fetched = await call<RoomMessageDto>("GET", `${room}/messages/${triggered.body.id}`);
      expect(fetched.status).toBe(200);
      expect(fetched.body.id).toBe(triggered.body.id);
      expect((await call("GET", `${room}/messages/10000000-0000-4000-8000-000000009999`)).status).toBe(404);

      const started = await call<StartAgentRunResponse>("POST", `/v2/agent-runs/${run.id}/start`);
      expect(started.body).toMatchObject({ started: true, run: { status: "running", sessionShare: { id: opened.body.id, name: "订单导出会话" } } });
      const completed = await call<AgentRunSummaryDto>("POST", `/v2/agent-runs/${run.id}/complete`, {
        replyBody: "讨论这边收到了",
        summary: "讨论这边收到了",
        events: [],
      });
      expect(completed.body.status).toBe("completed");
      const replyMessage = await call<RoomMessageDto>("GET", `${room}/messages/${completed.body.replyMessageId!}`);
      expect(replyMessage.status).toBe(200);
      expect(replyMessage.body).toMatchObject({
        authorKind: "agent",
        body: "讨论这边收到了",
        sessionShare: { id: opened.body.id, name: "订单导出会话" },
      });

      // 3. 分享卡片：建消息与卡片（含 mentions 建任务）、按 clientId 合并、取全文、撤回后推 room.message。
      const published = await call<PublishRoomShareCardResponse>("POST", `${room}/share-cards`, {
        clientId: "bridge-card-1",
        body: "分享一轮结论 @订单导出会话",
        mentions: [{ kind: "session", id: opened.body.id }],
        card: {
          kind: "rounds",
          title: "测试回合分享",
          sessionLabel: "订单导出会话",
          agentKind: "opencode",
          roundFrom: 1,
          roundTo: 1,
          content: {
            rounds: [{ index: 1, userText: "你好", answer: "你好，已就绪", startedAt: "2026-12-02T00:00:00.000Z" }],
          },
        },
      });
      expect(published.status).toBe(201);
      expect(published.body.message.shareCard).toMatchObject({
        id: published.body.card.id,
        title: "测试回合分享",
        retractedAt: null,
      });
      expect(published.body.message.shareCard?.summary).toContain("你好");
      const cardRun = published.body.message.runs[0]!;
      expect(cardRun).toMatchObject({ status: "queued", sessionShare: { id: opened.body.id, name: "订单导出会话" } });

      // 同一 clientId 重试合并返回 200。
      const retriedCard = await call<PublishRoomShareCardResponse>("POST", `${room}/share-cards`, {
        clientId: "bridge-card-1",
        body: "分享一轮结论 @订单导出会话",
        card: {
          kind: "rounds",
          title: "测试回合分享",
          sessionLabel: "订单导出会话",
          agentKind: "opencode",
          roundFrom: 1,
          roundTo: 1,
          content: {
            rounds: [{ index: 1, userText: "你好", answer: "你好，已就绪", startedAt: "2026-12-02T00:00:00.000Z" }],
          },
        },
      });
      expect(retriedCard.status).toBe(200);
      expect(retriedCard.body.card.id).toBe(published.body.card.id);

      const fullCard = await call<RoomShareCardDto>("GET", `/v2/room-share-cards/${published.body.card.id}`);
      expect(fullCard.status).toBe(200);
      expect(fullCard.body.content).toMatchObject({ rounds: [{ index: 1, userText: "你好", answer: "你好，已就绪" }] });

      const retracted = await call<RoomShareCardDto>("POST", `/v2/room-share-cards/${published.body.card.id}/retract`);
      expect(retracted.status).toBe(200);
      expect(retracted.body.retractedAt).not.toBeNull();
      expect(retracted.body.retractedBy?.id).toBe(GATE_C_FIXTURE_IDS.userMe);
      expect(retracted.body.content).toBeNull();
      expect(retracted.body.summary).toBe("");
      await events.waitFor(
        (frame) =>
          frame.startsWith("event: room") &&
          frame.includes('"type":"room.message"') &&
          frame.includes(published.body.message.id) &&
          frame.includes('"retractedBy"'),
      );

      // 4. 关闭共享：停掉排队中的任务（cardRun）、移出开放列表；关闭后再 @ 变成 offline（not_shared）。
      const closed = await call<SessionShareDto>("POST", `/v2/session-shares/${opened.body.id}/close`, { reason: "closed" });
      expect(closed.status).toBe(200);
      expect(closed.body.closedAt).not.toBeNull();
      expect(closed.body.closedReason).toBe("closed");
      const stoppedRun = fixture.collab.agentRuns().find((item) => item.id === cardRun.id);
      expect(stoppedRun).toMatchObject({ status: "stopped", reasonCode: "share_closed" });

      const remaining = await call<ListSessionSharesResponse>("GET", `${room}/session-shares`);
      expect(remaining.body.items.map((item) => item.id)).toEqual([unlisted.body.id]);

      const afterClose = await call<RoomMessageDto>("POST", `${room}/messages`, {
        clientId: "bridge-msg-2",
        body: "@订单导出会话 关掉后再试",
        mentions: [{ kind: "session", id: opened.body.id }],
      });
      expect(afterClose.status).toBe(201);
      expect(afterClose.body.runs[0]).toMatchObject({ status: "offline", reasonCode: "not_shared" });
    } finally {
      events.close();
      fixture.disableRoomSessionBridge();
    }
  });
});
