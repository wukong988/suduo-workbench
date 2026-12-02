import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AgentDto,
  AgentRunDetailDto,
  AgentRunSummaryDto,
  ListAgentRunsResponse,
  ListSessionSharesResponse,
  RequirementsHealthDto,
  RoomDto,
  RoomEventDto,
  RoomMessageDto,
  SessionShareDto,
  StartAgentRunResponse,
} from "@suduo/cloud-contracts";
import {
  ageAgent,
  createProject,
  createRequirement,
  createUser,
  defaultRoom,
  sendMessage,
  setupRoomsTest,
  type RoomsTestContext,
  type TestUser,
} from "./rooms-test-support.js";

let context: RoomsTestContext;
const published: RoomEventDto[] = [];

beforeAll(async () => {
  context = await setupRoomsTest({ name: "rooms_session_shares" });
  context.rooms.realtime.subscribe((event) => published.push(event));
});

afterAll(async () => {
  await context?.close();
});

interface Scene {
  owner: TestUser;
  asker: TestUser;
  outsider: TestUser;
  projectId: string;
  room: RoomDto;
  agent: AgentDto;
}

async function scene(label: string, kind: string = "claude-code"): Promise<Scene> {
  const owner = await createUser(context, `${label}主人`);
  const asker = await createUser(context, `${label}同事`);
  const outsider = await createUser(context, `${label}外人`);
  const project = await createProject(context, owner, `${label}项目`, [asker]);
  const room = await defaultRoom(context, owner, project.id);
  const res = await context.server.inject({
    method: "POST",
    url: "/v2/agents",
    headers: owner.headers,
    payload: { deviceKey: `dev-${randomUUID()}`, deviceName: "MacBook Pro", kind },
  });
  expect(res.statusCode, res.body).toBe(201);
  return { owner, asker, outsider, projectId: project.id, room, agent: res.json<AgentDto>() };
}

async function openSessionShare(
  user: TestUser,
  roomId: string,
  payload: Record<string, unknown>,
  expectedStatus = 201,
): Promise<SessionShareDto> {
  const response = await context.server.inject({
    method: "POST",
    url: `/v2/rooms/${roomId}/session-shares`,
    headers: user.headers,
    payload: {
      clientKey: `client-${randomUUID()}`,
      name: "导出接口",
      listed: true,
      duration: "until_closed",
      ...payload,
    },
  });
  expect(response.statusCode, response.body).toBe(expectedStatus);
  return response.json<SessionShareDto>();
}

async function post<T>(user: TestUser, url: string, payload?: Record<string, unknown>, status = 200): Promise<T> {
  const response = await context.server.inject({
    method: "POST",
    url,
    headers: user.headers,
    ...(payload === undefined ? {} : { payload }),
  });
  expect(response.statusCode, response.body).toBe(status);
  return response.json<T>();
}

async function runDetail(user: TestUser, runId: string): Promise<AgentRunDetailDto> {
  const response = await context.server.inject({ method: "GET", url: `/v2/agent-runs/${runId}`, headers: user.headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<AgentRunDetailDto>();
}

describe("共享会话：开启、合并、可见性、修改与关闭", () => {
  it("开启与按 (owner_id, client_key) 合并（201 → 200），关闭后重开复用同一行；校验 agent / 需求归属；写审计与推送", async () => {
    const s = await scene("合并");
    const req = await createRequirement(context, s.owner, s.projectId, { title: "导出接口需求" });
    const otherProject = await createProject(context, s.owner, "别的项目");
    const foreignReq = await createRequirement(context, s.owner, otherProject.id, { title: "别的需求" });

    // 别人的 agent → 404
    const notOwn = await context.server.inject({
      method: "POST",
      url: `/v2/rooms/${s.room.id}/session-shares`,
      headers: s.asker.headers,
      payload: { agentId: s.agent.id, clientKey: "k-not-own", name: "越权", listed: true, duration: "until_closed" },
    });
    expect(notOwn.statusCode).toBe(404);

    // 跨项目需求 → 400
    const badReq = await context.server.inject({
      method: "POST",
      url: `/v2/rooms/${s.room.id}/session-shares`,
      headers: s.owner.headers,
      payload: {
        agentId: s.agent.id,
        clientKey: "k-bad-req",
        name: "错需求",
        requirementId: foreignReq.id,
        listed: true,
        duration: "until_closed",
      },
    });
    expect(badReq.statusCode).toBe(400);

    const clientKey = `session-${randomUUID()}`;
    const before = published.length;
    const created = await openSessionShare(s.owner, s.room.id, {
      agentId: s.agent.id,
      clientKey,
      name: "导出接口",
      requirementId: req.id,
      listed: true,
      duration: "until_closed",
    }, 201);
    expect(created).toMatchObject({
      roomId: s.room.id,
      owner: { id: s.owner.id, displayName: s.owner.displayName },
      agent: { id: s.agent.id, kind: "claude-code", deviceName: "MacBook Pro" },
      name: "导出接口",
      requirement: { id: req.id, number: req.number },
      listed: true,
      expiresAt: null,
      closedAt: null,
      closedReason: null,
    });
    expect(published.slice(before).filter((event) => event.type === "room.session_shares")).toHaveLength(1);

    // 同一个 clientKey 再 POST → 合并更新返回 200，不是新建
    const updated = await openSessionShare(s.owner, s.room.id, {
      agentId: s.agent.id,
      clientKey,
      name: "导出接口 v2",
      requirementId: null,
      listed: false,
      duration: "two_hours",
    }, 200);
    expect(updated.id).toBe(created.id);
    expect(updated).toMatchObject({
      name: "导出接口 v2",
      requirement: null,
      listed: false,
      closedAt: null,
      closedReason: null,
    });
    expect(updated.expiresAt).not.toBeNull();

    // 关闭后再用同一个 clientKey POST → 重新打开（closedAt 置空）返回 200
    const closed = await post<SessionShareDto>(s.owner, `/v2/session-shares/${created.id}/close`, { reason: "session_gone" });
    expect(closed.closedAt).not.toBeNull();
    expect(closed.closedReason).toBe("session_gone");

    const reopened = await openSessionShare(s.owner, s.room.id, {
      agentId: s.agent.id,
      clientKey,
      name: "重新打开",
      listed: true,
      duration: "until_closed",
    }, 200);
    expect(reopened.id).toBe(created.id);
    expect(reopened).toMatchObject({ name: "重新打开", listed: true, closedAt: null, closedReason: null, expiresAt: null });

    const audits = await context.pool.query<{ action: string }>(
      "SELECT action FROM audit_logs WHERE resource_type = 'session_share' AND resource_id = $1 ORDER BY created_at",
      [created.id],
    );
    expect(audits.rows.map((row) => row.action)).toEqual([
      "session_share.opened",
      "session_share.opened",
      "session_share.closed",
      "session_share.opened",
    ]);
  });

  it("listed 可见性：别人只看 listed=true，主人还能看自己 listed=false；已关闭 / 已过期不出现在列表", async () => {
    const s = await scene("可见性");
    const listedShare = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "公开会话", listed: true });
    const unlistedShare = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "私用会话", listed: false });
    const closedShare = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "已关会话", listed: true });
    const expiredShare = await openSessionShare(s.owner, s.room.id, {
      agentId: s.agent.id,
      name: "已到期会话",
      listed: true,
      duration: "two_hours",
    });
    await post(s.owner, `/v2/session-shares/${closedShare.id}/close`);
    await context.pool.query("UPDATE session_shares SET expires_at = now() - interval '1 second' WHERE id = $1", [expiredShare.id]);

    const ownerList = (await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/session-shares`,
      headers: s.owner.headers,
    })).json<ListSessionSharesResponse>().items;
    expect(ownerList.map((item) => item.id)).toEqual([listedShare.id, unlistedShare.id]);

    const askerList = (await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/session-shares`,
      headers: s.asker.headers,
    })).json<ListSessionSharesResponse>().items;
    expect(askerList.map((item) => item.id)).toEqual([listedShare.id]);
  });

  it("PATCH 与 close 只限主人，别人（含项目成员与外人）均回 404", async () => {
    const s = await scene("权限");
    const share = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "原名", listed: true });

    for (const other of [s.asker, s.outsider]) {
      const patchRes = await context.server.inject({
        method: "PATCH",
        url: `/v2/session-shares/${share.id}`,
        headers: other.headers,
        payload: { name: "篡改" },
      });
      expect(patchRes.statusCode).toBe(404);
      const closeRes = await context.server.inject({
        method: "POST",
        url: `/v2/session-shares/${share.id}/close`,
        headers: other.headers,
      });
      expect(closeRes.statusCode).toBe(404);
    }

    const before = published.length;
    const patched = await context.server.inject({
      method: "PATCH",
      url: `/v2/session-shares/${share.id}`,
      headers: s.owner.headers,
      payload: { name: "新名字", listed: false, duration: "two_hours" },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json<SessionShareDto>()).toMatchObject({ id: share.id, name: "新名字", listed: false });
    expect(patched.json<SessionShareDto>().expiresAt).not.toBeNull();
    expect(published.slice(before).filter((event) => event.type === "room.session_shares")).toHaveLength(1);

    const closed = await post<SessionShareDto>(s.owner, `/v2/session-shares/${share.id}/close`);
    expect(closed.closedReason).toBe("closed");
    // 幂等再关一次不发重复事件
    const quiet = published.length;
    await post<SessionShareDto>(s.owner, `/v2/session-shares/${share.id}/close`);
    expect(published.slice(quiet)).toEqual([]);
  });
});

describe("@ 会话与任务执行", () => {
  it("@ 会话三种情况：可用 → queued；主人离线 → offline/owner_offline；已关闭 → offline/not_shared；跨房间 → 400；@all 不唤起", async () => {
    const s = await scene("唤起");
    const share = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "导出接口", listed: true });

    // 1. 可用 → queued，且 mention label 由服务端生成英文兜底
    const okMsg = await sendMessage(context, s.asker, s.room.id, {
      body: "@导出接口 改成分页",
      mentions: [{ kind: "session", id: share.id }],
    });
    expect(okMsg.mentions).toEqual([
      { kind: "session", id: share.id, label: `${s.owner.displayName}'s Claude Code · 导出接口` },
    ]);
    expect(okMsg.runs).toHaveLength(1);
    expect(okMsg.runs[0]).toMatchObject({
      status: "queued",
      queuePosition: 0,
      agent: { id: s.agent.id },
      sessionShare: { id: share.id, name: "导出接口" },
      reason: null,
      reasonCode: null,
    });

    // @all 不唤起会话
    const allMsg = await sendMessage(context, s.asker, s.room.id, {
      body: "@所有人 通知一下",
      mentions: [{ kind: "all" }],
    });
    expect(allMsg.runs).toEqual([]);

    // 2. 主人离线 → offline/owner_offline
    await ageAgent(context, s.agent.id, 120);
    const offlineMsg = await sendMessage(context, s.asker, s.room.id, {
      body: "@导出接口 离线测试",
      mentions: [{ kind: "session", id: share.id }],
    });
    expect(offlineMsg.runs[0]).toMatchObject({
      status: "offline",
      reason: "The owner is offline",
      reasonCode: "owner_offline",
      sessionShare: { id: share.id, name: "导出接口" },
    });

    // 3. 已关闭 → offline/not_shared（即使主人重新在线）
    await post(s.owner, `/v2/agents/${s.agent.id}/heartbeat`, { browserActive: true });
    await post(s.owner, `/v2/session-shares/${share.id}/close`);
    const closedMsg = await sendMessage(context, s.asker, s.room.id, {
      body: "@导出接口 已关闭测试",
      mentions: [{ kind: "session", id: share.id }],
    });
    expect(closedMsg.runs[0]).toMatchObject({
      status: "offline",
      reason: "Not shared to this room",
      reasonCode: "not_shared",
      sessionShare: { id: share.id, name: "导出接口" },
    });

    // 4. 另一个房间的共享 → 400
    const req = await createRequirement(context, s.owner, s.projectId, { title: "另一个房间需求" });
    const otherRoomRes = await context.server.inject({
      method: "POST",
      url: `/v2/requirements/${req.id}/rooms`,
      headers: s.owner.headers,
      payload: { name: "房间二", memberIds: [s.asker.id] },
    });
    expect(otherRoomRes.statusCode).toBe(201);
    const otherRoom = otherRoomRes.json<RoomDto>();
    const wrongRoom = await context.server.inject({
      method: "POST",
      url: `/v2/rooms/${otherRoom.id}/messages`,
      headers: s.asker.headers,
      payload: { clientId: randomUUID(), body: "@别的房间会话", mentions: [{ kind: "session", id: share.id }] },
    });
    expect(wrongRoom.statusCode).toBe(400);
  });

  it("非主人 @ listed=false 的共享建为 offline/not_shared，消息照常发出；主人自己 @ 则建 queued", async () => {
    const s = await scene("未列出");
    const unlisted = await openSessionShare(s.owner, s.room.id, {
      agentId: s.agent.id,
      name: "私人会话",
      listed: false,
    });

    const byOther = await sendMessage(context, s.asker, s.room.id, {
      body: "@私人会话 试试",
      mentions: [{ kind: "session", id: unlisted.id }],
    });
    expect(byOther.runs).toHaveLength(1);
    expect(byOther.runs[0]).toMatchObject({
      status: "offline",
      reason: "Not shared to this room",
      reasonCode: "not_shared",
      sessionShare: { id: unlisted.id, name: "私人会话" },
    });

    const byOwner = await sendMessage(context, s.owner, s.room.id, {
      body: "@私人会话 自己用",
      mentions: [{ kind: "session", id: unlisted.id }],
    });
    expect(byOwner.runs).toHaveLength(1);
    expect(byOwner.runs[0]).toMatchObject({
      status: "queued",
      queuePosition: 0,
      sessionShare: { id: unlisted.id, name: "私人会话" },
    });
  });

  it("一条消息 @ 同一个 agent 下的两个共享建出两条任务；queuePosition 按共享分别计算；complete 回复带上 sessionShare", async () => {
    const s = await scene("双共享");
    const shareA = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "后端会话" });
    const shareB = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "前端会话" });

    const first = await sendMessage(context, s.asker, s.room.id, {
      body: "@后端会话 @前端会话 一起看看",
      mentions: [
        { kind: "session", id: shareA.id },
        { kind: "session", id: shareB.id },
      ],
    });
    expect(first.runs).toHaveLength(2);
    const runA1 = first.runs.find((r) => r.sessionShare?.id === shareA.id)!;
    const runB1 = first.runs.find((r) => r.sessionShare?.id === shareB.id)!;
    expect(runA1).toMatchObject({ status: "queued", queuePosition: 0, agent: { id: s.agent.id }, sessionShare: { id: shareA.id, name: "后端会话" } });
    expect(runB1).toMatchObject({ status: "queued", queuePosition: 0, agent: { id: s.agent.id }, sessionShare: { id: shareB.id, name: "前端会话" } });

    // 再发一条只 @ shareA：shareA 排第 1，shareB 仍排第 0（互不影响）
    const second = await sendMessage(context, s.asker, s.room.id, {
      body: "@后端会话 再补一条",
      mentions: [{ kind: "session", id: shareA.id }],
    });
    expect(second.runs[0]).toMatchObject({ queuePosition: 1, sessionShare: { id: shareA.id, name: "后端会话" } });
    expect((await runDetail(s.owner, runB1.id)).queuePosition).toBe(0);

    // 列表和详情接口都带出 sessionShare
    const listRes = await context.server.inject({
      method: "GET",
      url: `/v2/agent-runs?agentId=${s.agent.id}&status=queued`,
      headers: s.owner.headers,
    });
    expect(listRes.statusCode).toBe(200);
    const listedRuns = listRes.json<ListAgentRunsResponse>().items;
    expect(listedRuns.find((r) => r.id === runA1.id)?.sessionShare).toEqual({ id: shareA.id, name: "后端会话" });
    expect(listedRuns.find((r) => r.id === runB1.id)?.sessionShare).toEqual({ id: shareB.id, name: "前端会话" });

    // 开始并完成 runA1：回复消息带上 RoomMessageDto.sessionShare
    await post<StartAgentRunResponse>(s.owner, `/v2/agent-runs/${runA1.id}/start`);
    const completed = await post<AgentRunSummaryDto>(s.owner, `/v2/agent-runs/${runA1.id}/complete`, {
      replyBody: "已经改成游标分页。",
      summary: "已改游标分页",
      events: [{ kind: "turn" }],
    });
    expect(completed.replyMessageId).not.toBeNull();
    const replyRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/${completed.replyMessageId}`,
      headers: s.asker.headers,
    });
    expect(replyRes.statusCode).toBe(200);
    expect(replyRes.json<RoomMessageDto>()).toMatchObject({
      id: completed.replyMessageId,
      authorKind: "agent",
      sessionShare: { id: shareA.id, name: "后端会话" },
      body: "已经改成游标分页。",
    });
  });

  it("close 停掉该共享的排队中和执行中任务（不影响同 agent 的另一个共享）；start 时共享已关直接停掉", async () => {
    const s = await scene("关闭停任务");
    const shareA = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "会话 A" });
    const shareB = await openSessionShare(s.owner, s.room.id, { agentId: s.agent.id, name: "会话 B" });

    const runningA = (await sendMessage(context, s.asker, s.room.id, { body: "1", mentions: [{ kind: "session", id: shareA.id }] })).runs[0]!;
    const queuedA = (await sendMessage(context, s.asker, s.room.id, { body: "2", mentions: [{ kind: "session", id: shareA.id }] })).runs[0]!;
    const queuedB = (await sendMessage(context, s.asker, s.room.id, { body: "3", mentions: [{ kind: "session", id: shareB.id }] })).runs[0]!;
    await post(s.owner, `/v2/agent-runs/${runningA.id}/start`);

    const before = published.length;
    await post(s.owner, `/v2/session-shares/${shareA.id}/close`);
    expect(await runDetail(s.asker, queuedA.id)).toMatchObject({
      status: "stopped",
      reason: "Sharing was turned off",
      reasonCode: "share_closed",
    });
    expect(await runDetail(s.asker, runningA.id)).toMatchObject({
      status: "running",
      stopRequested: true,
      reasonCode: "share_closed",
    });
    // 同 agent 的另一个共享任务不受影响
    expect((await runDetail(s.asker, queuedB.id)).status).toBe("queued");
    const eventTypes = published.slice(before).map((event) => event.type).sort();
    expect(eventTypes).toEqual(["room.run", "room.run", "room.session_shares"]);

    // start 时共享已关（模拟并发：直接改库关闭共享行，再调 start）
    await context.pool.query("UPDATE session_shares SET closed_at = now(), closed_reason = 'closed' WHERE id = $1", [shareB.id]);
    const beforeStart = published.length;
    const startRes = await post<StartAgentRunResponse>(s.owner, `/v2/agent-runs/${queuedB.id}/start`);
    expect(startRes).toMatchObject({
      started: false,
      run: {
        id: queuedB.id,
        status: "stopped",
        reason: "Sharing was turned off",
        reasonCode: "share_closed",
      },
    });
    expect(published.slice(beforeStart).filter((event) => event.type === "room.run")).toHaveLength(1);
  });

  it("RoomSweeper 到期清扫：关闭到期 session_shares（closed_reason=expired）并停掉它们的任务", async () => {
    const s = await scene("到期清扫");
    const share = await openSessionShare(s.owner, s.room.id, {
      agentId: s.agent.id,
      name: "限时会话",
      duration: "two_hours",
    });
    const run = (await sendMessage(context, s.asker, s.room.id, {
      body: "@限时会话 帮看下",
      mentions: [{ kind: "session", id: share.id }],
    })).runs[0]!;
    await context.pool.query("UPDATE session_shares SET expires_at = now() - interval '1 second' WHERE id = $1", [share.id]);

    const before = published.length;
    const sweep = await context.rooms.sweeper.runOnce();
    expect(sweep.expiredShares).toBeGreaterThanOrEqual(1);
    expect(await runDetail(s.asker, run.id)).toMatchObject({
      status: "stopped",
      reason: "Sharing expired",
      reasonCode: "share_expired",
    });
    const row = await context.pool.query<{ closed_reason: string | null }>(
      "SELECT closed_reason FROM session_shares WHERE id = $1",
      [share.id],
    );
    expect(row.rows[0]).toEqual({ closed_reason: "expired" });
    const events = published.slice(before);
    expect(events.some((event) => event.type === "room.session_shares" && event.sessionShare?.id === share.id)).toBe(true);
    expect(events.some((event) => event.type === "room.run" && event.run?.id === run.id)).toBe(true);
  });

  it("成员离开项目：同事务关闭他在该项目的共享会话、停掉排队中与执行中任务、写审计与推事件（不发系统消息），不影响别人或别的项目", async () => {
    const admin = await createUser(context, "离项管理员");
    const departing = await createUser(context, "离项成员");
    const colleague = await createUser(context, "留任同事");
    const project = await createProject(context, admin, "离项共享项目", [departing, colleague]);
    const otherProject = await createProject(context, departing, "离项成员自己的项目");

    const defaultRoomA = await defaultRoom(context, admin, project.id);
    const req = await createRequirement(context, admin, project.id, { title: "离项讨论需求" });
    const reqRoomRes = await context.server.inject({
      method: "POST",
      url: `/v2/requirements/${req.id}/rooms`,
      headers: admin.headers,
      payload: { name: "离项需求讨论", memberIds: [departing.id, colleague.id] },
    });
    expect(reqRoomRes.statusCode, reqRoomRes.body).toBe(201);
    const reqRoom = reqRoomRes.json<RoomDto>();
    const otherRoom = await defaultRoom(context, departing, otherProject.id);

    const registerFor = async (user: TestUser): Promise<AgentDto> => {
      const res = await context.server.inject({
        method: "POST",
        url: "/v2/agents",
        headers: user.headers,
        payload: { deviceKey: `dev-${randomUUID()}`, deviceName: "MacBook Pro", kind: "claude-code" },
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<AgentDto>();
    };
    const departingAgent = await registerFor(departing);
    const colleagueAgent = await registerFor(colleague);

    const shareDefault = await openSessionShare(departing, defaultRoomA.id, {
      agentId: departingAgent.id,
      name: "默认讨论会话",
      listed: true,
    });
    const shareReq = await openSessionShare(departing, reqRoom.id, {
      agentId: departingAgent.id,
      name: "需求讨论会话",
      listed: true,
    });
    const shareOtherProject = await openSessionShare(departing, otherRoom.id, {
      agentId: departingAgent.id,
      name: "别的项目会话",
      listed: true,
    });
    const shareColleague = await openSessionShare(colleague, defaultRoomA.id, {
      agentId: colleagueAgent.id,
      name: "同事的会话",
      listed: true,
    });

    const queuedRun = (await sendMessage(context, colleague, defaultRoomA.id, {
      body: "@默认讨论会话 排队任务",
      mentions: [{ kind: "session", id: shareDefault.id }],
    })).runs[0]!;
    const runningRun = (await sendMessage(context, colleague, reqRoom.id, {
      body: "@需求讨论会话 执行中任务",
      mentions: [{ kind: "session", id: shareReq.id }],
    })).runs[0]!;
    await post(departing, `/v2/agent-runs/${runningRun.id}/start`);
    const otherProjectRun = (await sendMessage(context, departing, otherRoom.id, {
      body: "@别的项目会话 别停",
      mentions: [{ kind: "session", id: shareOtherProject.id }],
    })).runs[0]!;
    const colleagueRun = (await sendMessage(context, admin, defaultRoomA.id, {
      body: "@同事的会话 别停",
      mentions: [{ kind: "session", id: shareColleague.id }],
    })).runs[0]!;

    const messageCountBefore = (
      await context.pool.query<{ count: number }>(
        "SELECT count(*)::integer AS count FROM room_messages WHERE room_id = ANY($1::uuid[])",
        [[defaultRoomA.id, reqRoom.id]],
      )
    ).rows[0]!.count;

    const before = published.length;
    const removed = await context.server.inject({
      method: "DELETE",
      url: `/v2/projects/${project.id}/members/${departing.id}`,
      headers: admin.headers,
    });
    expect(removed.statusCode, removed.body).toBe(204);

    // 共享会话：他在本项目的都关闭（closed_reason=closed），别的项目与同事的不动。
    const shareRows = await context.pool.query<{ id: string; closed_at: Date | null; closed_reason: string | null }>(
      "SELECT id, closed_at, closed_reason FROM session_shares WHERE id = ANY($1::uuid[])",
      [[shareDefault.id, shareReq.id, shareOtherProject.id, shareColleague.id]],
    );
    const shareRow = (id: string) => shareRows.rows.find((row) => row.id === id);
    expect(shareRow(shareDefault.id)?.closed_at).not.toBeNull();
    expect(shareRow(shareDefault.id)?.closed_reason).toBe("closed");
    expect(shareRow(shareReq.id)?.closed_at).not.toBeNull();
    expect(shareRow(shareReq.id)?.closed_reason).toBe("closed");
    expect(shareRow(shareOtherProject.id)).toMatchObject({ closed_at: null, closed_reason: null });
    expect(shareRow(shareColleague.id)).toMatchObject({ closed_at: null, closed_reason: null });

    // 任务：排队中的停止，执行中的置 stop_requested，均为 share_closed；别的项目与同事的任务不受影响。
    expect(await runDetail(colleague, queuedRun.id)).toMatchObject({
      status: "stopped",
      reasonCode: "share_closed",
    });
    expect(await runDetail(colleague, runningRun.id)).toMatchObject({
      status: "running",
      stopRequested: true,
      reasonCode: "share_closed",
    });
    expect(await runDetail(departing, otherProjectRun.id)).toMatchObject({
      status: "queued",
      stopRequested: false,
    });
    expect(await runDetail(colleague, colleagueRun.id)).toMatchObject({
      status: "queued",
      stopRequested: false,
    });

    // 不发系统消息。
    const messageCountAfter = (
      await context.pool.query<{ count: number }>(
        "SELECT count(*)::integer AS count FROM room_messages WHERE room_id = ANY($1::uuid[])",
        [[defaultRoomA.id, reqRoom.id]],
      )
    ).rows[0]!.count;
    expect(messageCountAfter).toBe(messageCountBefore);

    // 审计：每条关掉的共享会话记一条 session_share.closed，after.closedReason = owner_left_project。
    const audits = await context.pool.query<{
      actor_id: string;
      resource_id: string;
      action: string;
      after_json: Record<string, unknown> | null;
    }>(
      "SELECT actor_id, resource_id, action, after_json FROM audit_logs WHERE project_id = $1 AND resource_type = 'session_share' AND action = 'session_share.closed'",
      [project.id],
    );
    expect(audits.rows.map((row) => row.resource_id).sort()).toEqual([shareDefault.id, shareReq.id].sort());
    expect(audits.rows.every((row) => row.actor_id === admin.id && row.after_json?.["closedReason"] === "owner_left_project")).toBe(true);

    // 事件：推 room.session_shares 和受影响的 room.run，不推 room.message。
    const events = published.slice(before);
    expect(events.filter((event) => event.type === "room.session_shares").map((event) => event.sessionShare?.id).sort()).toEqual(
      [shareDefault.id, shareReq.id].sort(),
    );
    expect(events.filter((event) => event.type === "room.run").map((event) => event.run?.id).sort()).toEqual(
      [queuedRun.id, runningRun.id].sort(),
    );
    expect(events.filter((event) => event.type === "room.message")).toEqual([]);
  });
});

describe("单条消息接口与健康检查功能标志", () => {
  it("GET /v2/rooms/:roomId/messages/:messageId：项目成员可读、非成员 404、跨房间或不存在 404", async () => {
    const s = await scene("单条消息");
    const sent = await sendMessage(context, s.owner, s.room.id, { body: "单独取这一条" });

    const ok = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/${sent.id}`,
      headers: s.asker.headers,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json<RoomMessageDto>()).toMatchObject({
      id: sent.id,
      roomId: s.room.id,
      body: "单独取这一条",
      sessionShare: null,
    });

    // 非成员 → 404
    const outsiderRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/${sent.id}`,
      headers: s.outsider.headers,
    });
    expect(outsiderRes.statusCode).toBe(404);

    // 不存在的消息 → 404
    const missingRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/${randomUUID()}`,
      headers: s.asker.headers,
    });
    expect(missingRes.statusCode).toBe(404);

    // 跨房间 → 404
    const req = await createRequirement(context, s.owner, s.projectId, { title: "隔离需求" });
    const otherRoom = (await context.server.inject({
      method: "POST",
      url: `/v2/requirements/${req.id}/rooms`,
      headers: s.owner.headers,
      payload: { name: "隔离房间", memberIds: [s.asker.id] },
    })).json<RoomDto>();
    const crossRoomRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${otherRoom.id}/messages/${sent.id}`,
      headers: s.asker.headers,
    });
    expect(crossRoomRes.statusCode).toBe(404);
  });

  it("GET /v2/health 声明 session_shares_v1", async () => {
    const res = await context.server.inject({ method: "GET", url: "/v2/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json<RequirementsHealthDto>().features).toContain("session_shares_v1");
  });
});
