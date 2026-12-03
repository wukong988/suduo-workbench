import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ROOM_SHARE_CARD_SUMMARY_MAX,
  SHARED_ITEM_MAX_BYTES,
  type ListRoomMessagesResponse,
  type PublishRoomShareCardResponse,
  type RequirementsHealthDto,
  type RoomDto,
  type RoomEventDto,
  type RoomMessageDto,
  type RoomShareCardDto,
  type RoomShareCardExcerptContent,
  type RoomShareCardRoundsContent,
  type SearchRoomMessagesResponse,
  type SessionShareDto,
} from "@suduo/cloud-contracts";
import {
  ageAgent,
  createProject,
  createRequirement,
  createUser,
  defaultRoom,
  openShare,
  registerAgent,
  sendMessage,
  setupRoomsTest,
  type RoomsTestContext,
  type TestUser,
} from "./rooms-test-support.js";

/** 讨论与会话互通 S3a（迁移 025，技术设计 7.1 / 7.2）：讨论里的会话分享卡片。 */

let context: RoomsTestContext;
const published: RoomEventDto[] = [];

beforeAll(async () => {
  context = await setupRoomsTest({ name: "rooms_share_cards" });
  context.rooms.realtime.subscribe((event) => published.push(event));
});

afterAll(async () => {
  await context?.close();
});

interface Scene {
  alice: TestUser;
  bob: TestUser;
  outsider: TestUser;
  projectId: string;
  room: RoomDto;
}

async function scene(label: string): Promise<Scene> {
  const alice = await createUser(context, `${label}甲方`);
  const bob = await createUser(context, `${label}同事`);
  const outsider = await createUser(context, `${label}外人`);
  const project = await createProject(context, alice, `${label}项目`, [bob]);
  const room = await defaultRoom(context, alice, project.id);
  return { alice, bob, outsider, projectId: project.id, room };
}

const SAMPLE_ROUNDS: RoomShareCardRoundsContent = {
  rounds: [
    {
      userText: "帮我排查导出接口超时的问题",
      answer: "定位到分页查询缺少索引，加上复合索引后 P99 降到 40ms。",
      files: ["src/export/query.ts"],
      commands: [{ command: "pnpm test export", exitCode: 0 }],
      startedAt: 1_760_000_000_000,
    },
    {
      userText: "顺便补一下回归测试",
      answer: "已补齐边界页码与空结果集的测试。",
      files: ["test/export.test.ts"],
      commands: [{ command: "pnpm test", exitCode: 0 }],
      startedAt: 1_760_000_060_000,
    },
  ],
};

const SAMPLE_EXCERPT: RoomShareCardExcerptContent = {
  text: "加上复合索引 (project_id, created_at DESC) 后，导出查询不再全表扫描。",
  roundIndex: 3,
  role: "agent",
};

async function publishCard(
  user: TestUser,
  roomId: string,
  payload: Record<string, unknown>,
  expectedStatus = 201,
): Promise<PublishRoomShareCardResponse> {
  const response = await context.server.inject({
    method: "POST",
    url: `/v2/rooms/${roomId}/share-cards`,
    headers: user.headers,
    payload: {
      clientId: `card-${randomUUID()}`,
      body: "",
      card: {
        kind: "rounds",
        title: "导出接口排查（第 3–4 轮）",
        content: SAMPLE_ROUNDS,
        sessionLabel: "导出接口",
        agentKind: "claude-code",
        roundFrom: 3,
        roundTo: 4,
      },
      ...payload,
    },
  });
  expect(response.statusCode, response.body).toBe(expectedStatus);
  return response.json<PublishRoomShareCardResponse>();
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

describe("讨论里的分享卡片：发布与按 clientId 合并", () => {
  it("在一个事务里建消息和卡片，附言可空；按 (room_id, client_id) 合并重试（201 → 200）；发 room.message 并写不含标题与内容的审计", async () => {
    const s = await scene("发布合并");
    const clientId = `retry-${randomUUID()}`;
    const before = published.length;

    const first = await publishCard(
      s.alice,
      s.room.id,
      {
        clientId,
        body: "",
        card: {
          kind: "rounds",
          title: "机密排查标题",
          content: SAMPLE_ROUNDS,
          sessionLabel: "机密会话名",
          agentKind: "claude-code",
          roundFrom: 3,
          roundTo: 4,
        },
      },
      201,
    );

    expect(first.message).toMatchObject({
      roomId: s.room.id,
      clientId,
      authorKind: "user",
      author: { id: s.alice.id, displayName: s.alice.displayName },
      body: "",
      shareCard: {
        id: first.card.id,
        kind: "rounds",
        title: "机密排查标题",
        sessionLabel: "机密会话名",
        agentKind: "claude-code",
        roundFrom: 3,
        roundTo: 4,
        publishedBy: { id: s.alice.id, displayName: s.alice.displayName },
        retractedAt: null,
        retractedBy: null,
      },
    });
    expect(first.message.shareCard?.summary).toContain("帮我排查导出接口超时的问题");
    expect(first.message.shareCard?.summary).toContain("定位到分页查询缺少索引");
    expect("content" in (first.message.shareCard ?? {})).toBe(false);
    expect(first.card).toMatchObject({
      id: first.message.shareCard?.id,
      roomId: s.room.id,
      messageId: first.message.id,
      kind: "rounds",
      content: SAMPLE_ROUNDS,
      sizeBytes: Buffer.byteLength(JSON.stringify(SAMPLE_ROUNDS), "utf8"),
    });
    expect(first.truncatedFields).toBeUndefined();

    // 推出 room.message 事件，消息带 shareCard 摘要。
    const eventsAfterFirst = published.slice(before);
    expect(eventsAfterFirst.filter((event) => event.type === "room.message")).toHaveLength(1);
    expect(eventsAfterFirst[0]?.message?.shareCard?.id).toBe(first.card.id);

    // 用同一 (room_id, client_id) 顺序重试与并发重试：合并返回 200，不重复建消息 / 卡片 / 事件 / 审计。
    const retry = await publishCard(s.alice, s.room.id, { clientId, body: "重试时换了文案" }, 200);
    expect(retry.message.id).toBe(first.message.id);
    expect(retry.card.id).toBe(first.card.id);
    expect(retry.message.body).toBe("");

    const concurrentClientId = `concurrent-${randomUUID()}`;
    const concurrent = await Promise.all([
      context.server.inject({
        method: "POST",
        url: `/v2/rooms/${s.room.id}/share-cards`,
        headers: s.alice.headers,
        payload: {
          clientId: concurrentClientId,
          body: "并发附言",
          card: {
            kind: "excerpt",
            title: "摘录卡片",
            content: SAMPLE_EXCERPT,
            sessionLabel: "导出接口",
            agentKind: "codex",
            roundFrom: 3,
            roundTo: 3,
          },
        },
      }),
      context.server.inject({
        method: "POST",
        url: `/v2/rooms/${s.room.id}/share-cards`,
        headers: s.alice.headers,
        payload: {
          clientId: concurrentClientId,
          body: "并发附言",
          card: {
            kind: "excerpt",
            title: "摘录卡片",
            content: SAMPLE_EXCERPT,
            sessionLabel: "导出接口",
            agentKind: "codex",
            roundFrom: 3,
            roundTo: 3,
          },
        },
      }),
    ]);
    expect(concurrent.map((item) => item.statusCode).sort()).toEqual([200, 201]);
    expect(concurrent[0]!.json<PublishRoomShareCardResponse>().card.id).toBe(
      concurrent[1]!.json<PublishRoomShareCardResponse>().card.id,
    );

    // 审计：只记一条发布审计，且不记标题、会话名与内容（照 S11）。
    const audits = await context.pool.query<{ action: string; after_json: Record<string, unknown> | null }>(
      "SELECT action, after_json FROM audit_logs WHERE resource_type = 'room_share_card' AND resource_id = $1",
      [first.card.id],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.action).toBe("room_share_card.published");
    expect(audits.rows[0]?.after_json).toEqual({
      roomId: s.room.id,
      messageId: first.message.id,
      kind: "rounds",
      agentKind: "claude-code",
      roundFrom: 3,
      roundTo: 4,
      sizeBytes: first.card.sizeBytes,
    });
    expect(JSON.stringify(audits.rows[0]?.after_json)).not.toContain("机密排查标题");
    expect(JSON.stringify(audits.rows[0]?.after_json)).not.toContain("机密会话名");
    expect(JSON.stringify(audits.rows[0]?.after_json)).not.toContain("分页查询");
  });

  it("归档的讨论照发消息规则照常收下；需求讨论分享自动加入成员并带需求审计归属", async () => {
    const s = await scene("归档与需求");
    const req = await createRequirement(context, s.alice, s.projectId, { title: "分享需求" });
    const reqRoomRes = await context.server.inject({
      method: "POST",
      url: `/v2/requirements/${req.id}/rooms`,
      headers: s.alice.headers,
      payload: { name: "需求讨论" },
    });
    expect(reqRoomRes.statusCode).toBe(201);
    const reqRoom = reqRoomRes.json<RoomDto>();

    // 归档房间
    const archiveRes = await context.server.inject({
      method: "PATCH",
      url: `/v2/rooms/${reqRoom.id}`,
      headers: s.alice.headers,
      payload: { archived: true },
    });
    expect(archiveRes.statusCode).toBe(200);

    // 同事（原非房间成员）往已归档的需求房间发分享卡片：照常收下、自动加入、审计带 requirement_id。
    const created = await publishCard(s.bob, reqRoom.id, { body: "晚到的分享" }, 201);
    expect(created.message.roomId).toBe(reqRoom.id);

    const audit = await context.pool.query<{ requirement_id: string | null }>(
      "SELECT requirement_id FROM audit_logs WHERE resource_type = 'room_share_card' AND resource_id = $1",
      [created.card.id],
    );
    expect(audit.rows[0]?.requirement_id).toBe(req.id);
  });
});

describe("清洗、截断与大小上限", () => {
  it("去掉 NUL、孤立代理字符换成 U+FFFD、剥离多余字段；单字段超长截断并列出 truncatedFields", async () => {
    const s = await scene("清洗截断");

    const dirtyRounds = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "附言\u0000半个\ud83d表情",
        card: {
          kind: "rounds",
          title: `${"标".repeat(250)}\u0000`,
          sessionLabel: `${"会".repeat(220)}\u0000`,
          agentKind: "claude-code",
          roundFrom: 1,
          roundTo: 1,
          content: {
            extraTopLevel: "会被去掉",
            rounds: [
              {
                userText: "问题\u0000内容",
                answer: "回答 \ud83d 孤立代理",
                files: ["src/a.ts"],
                commands: [{ command: "c".repeat(4_500), exitCode: "bad", extra: 1 }],
                startedAt: "not-a-number",
                secret: "多余字段",
              },
            ],
          },
        },
      },
      201,
    );

    expect(dirtyRounds.message.body).toBe("附言半个\ufffd表情");
    expect(Array.from(dirtyRounds.card.title)).toHaveLength(200);
    expect(dirtyRounds.card.title.endsWith("…")).toBe(true);
    expect(Array.from(dirtyRounds.card.sessionLabel)).toHaveLength(200);
    expect(dirtyRounds.card.sessionLabel.endsWith("…")).toBe(true);
    expect(dirtyRounds.truncatedFields).toEqual([
      "content.rounds[0].commands[0].command",
      "title",
      "sessionLabel",
    ]);
    const roundsContent = dirtyRounds.card.content as RoomShareCardRoundsContent;
    expect("extraTopLevel" in (roundsContent as unknown as Record<string, unknown>)).toBe(false);
    expect(roundsContent.rounds[0]).toEqual({
      userText: "问题内容",
      answer: "回答 \ufffd 孤立代理",
      files: ["src/a.ts"],
      commands: [{ command: `${"c".repeat(3_999)}…`, exitCode: null }],
      startedAt: null,
    });

    // excerpt 清洗与截断
    const dirtyExcerpt = await publishCard(
      s.alice,
      s.room.id,
      {
        card: {
          kind: "excerpt",
          title: "超长摘录",
          sessionLabel: "排查会话",
          agentKind: "codex",
          roundFrom: 2,
          roundTo: 2,
          content: {
            text: `前缀\u0000\udc00${"字".repeat(20_500)}`,
            roundIndex: 2,
            role: "user",
            extra: "去掉",
          },
        },
      },
      201,
    );
    expect(dirtyExcerpt.truncatedFields).toEqual(["content.text"]);
    const excerptContent = dirtyExcerpt.card.content as RoomShareCardExcerptContent;
    expect(excerptContent.role).toBe("user");
    expect(excerptContent.roundIndex).toBe(2);
    expect("extra" in (excerptContent as unknown as Record<string, unknown>)).toBe(false);
    expect(excerptContent.text.startsWith("前缀\ufffd")).toBe(true);
    expect(Array.from(excerptContent.text)).toHaveLength(20_000);
    expect(Array.from(dirtyExcerpt.card.summary).length).toBeLessThanOrEqual(ROOM_SHARE_CARD_SUMMARY_MAX);
  });

  it("内容超过总大小上限（1.5 MB）报 400 并带大小和上限；请求体超 3 MB 报 413；非法参数报 400", async () => {
    const s = await scene("上限校验");
    const post = (payload: Record<string, unknown>) =>
      context.server.inject({
        method: "POST",
        url: `/v2/rooms/${s.room.id}/share-cards`,
        headers: s.alice.headers,
        payload,
      });

    // 100 轮 * 19000 字节 ≈ 1.9 MB > 1.5 MB（1,572,864）
    const tooLarge = await post({
      clientId: `huge-${randomUUID()}`,
      body: "",
      card: {
        kind: "rounds",
        title: "太大了",
        sessionLabel: "导出接口",
        agentKind: "claude-code",
        roundFrom: 1,
        roundTo: 100,
        content: {
          rounds: Array.from({ length: 100 }, () => ({
            userText: "x".repeat(19_000),
            answer: null,
            files: [],
            commands: [],
            startedAt: null,
          })),
        },
      },
    });
    expect(tooLarge.statusCode).toBe(400);
    const largeError = tooLarge.json<{ error: { code: string; details: { sizeBytes: number; limit: number } } }>().error;
    expect(largeError.code).toBe("VALIDATION_ERROR");
    expect(largeError.details.limit).toBe(SHARED_ITEM_MAX_BYTES.snapshot);
    expect(largeError.details.sizeBytes).toBeGreaterThan(SHARED_ITEM_MAX_BYTES.snapshot);

    // 超过 3 MB 路由请求体上限 → 413
    const overBody = await post({
      clientId: `over-${randomUUID()}`,
      body: "",
      card: {
        kind: "rounds",
        title: "超请求体",
        sessionLabel: "导出接口",
        agentKind: "claude-code",
        roundFrom: 1,
        roundTo: 200,
        content: {
          rounds: Array.from({ length: 200 }, () => ({
            userText: "x".repeat(19_000),
            answer: null,
            files: [],
            commands: [],
            startedAt: null,
          })),
        },
      },
    });
    expect(overBody.statusCode).toBe(413);

    // roundTo < roundFrom
    const badRange = await post({
      clientId: `range-${randomUUID()}`,
      body: "",
      card: {
        kind: "excerpt",
        title: "倒置回合",
        sessionLabel: "会话",
        agentKind: "codex",
        roundFrom: 5,
        roundTo: 3,
        content: SAMPLE_EXCERPT,
      },
    });
    expect(badRange.statusCode).toBe(400);

    // excerpt role 非法 / roundIndex 非法
    const badRole = await post({
      clientId: `role-${randomUUID()}`,
      body: "",
      card: {
        kind: "excerpt",
        title: "错角色",
        sessionLabel: "会话",
        agentKind: "codex",
        roundFrom: 1,
        roundTo: 1,
        content: { text: "hi", roundIndex: 1, role: "system" },
      },
    });
    expect(badRole.statusCode).toBe(400);

    const badRoundIndex = await post({
      clientId: `idx-${randomUUID()}`,
      body: "",
      card: {
        kind: "excerpt",
        title: "错回合号",
        sessionLabel: "会话",
        agentKind: "codex",
        roundFrom: 1,
        roundTo: 1,
        content: { text: "hi", roundIndex: 0, role: "agent" },
      },
    });
    expect(badRoundIndex.statusCode).toBe(400);
  });
});

describe("列表、话题、单条消息、搜索带摘要；取全文与撤回", () => {
  it("列表、话题、单条消息、搜索都带 shareCard 摘要；GET 取全文；任意项目成员可撤回并推 room.message，撤回后摘要为空", async () => {
    const s = await scene("读写撤回");
    // 先发一条普通消息作为话题根
    const root = await sendMessage(context, s.alice, s.room.id, { body: "讨论一下导出性能" });
    expect(root.shareCard).toBeNull();

    // 主时间线发一条 rounds 卡片（附言含搜索关键词）
    const mainCard = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "这是主时间线的导出性能定位卡片",
        card: {
          kind: "rounds",
          title: "导出性能定位",
          content: {
            rounds: [
              {
                userText: `问题：${"问".repeat(300)}`,
                answer: `回答：${"答".repeat(400)}`,
                files: ["src/export.ts"],
                commands: [],
                startedAt: 1_760_000_000_000,
              },
            ],
          },
          sessionLabel: "导出性能会话",
          agentKind: "claude-code",
          roundFrom: 1,
          roundTo: 1,
        },
      },
      201,
    );
    expect(Array.from(mainCard.card.summary).length).toBeLessThanOrEqual(ROOM_SHARE_CARD_SUMMARY_MAX);
    expect(mainCard.card.summary).toContain("问题：");
    expect(mainCard.card.summary).toContain("回答：");

    // 话题里发一条 excerpt 卡片
    const threadCard = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "话题里补一段摘录",
        threadRootId: root.id,
        card: {
          kind: "excerpt",
          title: "索引结论摘录",
          content: SAMPLE_EXCERPT,
          sessionLabel: "导出性能会话",
          agentKind: "codex",
          roundFrom: 3,
          roundTo: 3,
        },
      },
      201,
    );

    // 1. 消息列表带摘要
    const listRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages`,
      headers: s.bob.headers,
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json<ListRoomMessagesResponse>().items;
    expect(listed.find((item) => item.id === root.id)?.shareCard).toBeNull();
    const listedMain = listed.find((item) => item.id === mainCard.message.id);
    expect(listedMain?.shareCard).toMatchObject({
      id: mainCard.card.id,
      kind: "rounds",
      title: "导出性能定位",
      sessionLabel: "导出性能会话",
      agentKind: "claude-code",
      roundFrom: 1,
      roundTo: 1,
      summary: mainCard.card.summary,
      publishedBy: { id: s.alice.id, displayName: s.alice.displayName },
      retractedAt: null,
      retractedBy: null,
    });
    expect("content" in (listedMain?.shareCard ?? {})).toBe(false);

    // 2. 话题列表带摘要
    const threadRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages?threadRootId=${root.id}`,
      headers: s.bob.headers,
    });
    expect(threadRes.statusCode).toBe(200);
    const threadItems = threadRes.json<ListRoomMessagesResponse>().items;
    const listedThreadCard = threadItems.find((item) => item.id === threadCard.message.id);
    expect(listedThreadCard?.shareCard).toMatchObject({
      id: threadCard.card.id,
      kind: "excerpt",
      title: "索引结论摘录",
      summary: SAMPLE_EXCERPT.text,
      retractedAt: null,
      retractedBy: null,
    });

    // 3. 单条消息带摘要
    const singleRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/${mainCard.message.id}`,
      headers: s.bob.headers,
    });
    expect(singleRes.statusCode).toBe(200);
    expect(singleRes.json<RoomMessageDto>().shareCard?.id).toBe(mainCard.card.id);
    expect(singleRes.json<RoomMessageDto>().shareCard?.summary).toBe(mainCard.card.summary);

    // 4. 搜索结果带摘要
    const searchRes = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/search?q=${encodeURIComponent("导出性能定位卡片")}`,
      headers: s.bob.headers,
    });
    expect(searchRes.statusCode).toBe(200);
    const searchItems = searchRes.json<SearchRoomMessagesResponse>().items;
    expect(searchItems).toHaveLength(1);
    expect(searchItems[0]?.shareCard?.id).toBe(mainCard.card.id);
    expect(searchItems[0]?.shareCard?.summary).toBe(mainCard.card.summary);

    // 5. 同事取全文
    const detailRes = await context.server.inject({
      method: "GET",
      url: `/v2/room-share-cards/${threadCard.card.id}`,
      headers: s.bob.headers,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json<RoomShareCardDto>()).toMatchObject({
      id: threadCard.card.id,
      roomId: s.room.id,
      messageId: threadCard.message.id,
      kind: "excerpt",
      title: "索引结论摘录",
      content: SAMPLE_EXCERPT,
      retractedAt: null,
      retractedBy: null,
    });

    // 6. 撤回：非发布人的项目成员（bob）也能撤，content 置空、summary 清空、记下撤回人，并推 room.message
    const beforeRetract = published.length;
    const retractRes = await context.server.inject({
      method: "POST",
      url: `/v2/room-share-cards/${mainCard.card.id}/retract`,
      headers: s.bob.headers,
    });
    expect(retractRes.statusCode, retractRes.body).toBe(200);
    const retracted = retractRes.json<RoomShareCardDto>();
    expect(retracted).toMatchObject({
      id: mainCard.card.id,
      title: "导出性能定位",
      sessionLabel: "导出性能会话",
      content: null,
      summary: "",
      sizeBytes: mainCard.card.sizeBytes,
      publishedBy: { id: s.alice.id, displayName: s.alice.displayName },
      retractedBy: { id: s.bob.id, displayName: s.bob.displayName },
    });
    expect(retracted.retractedAt).not.toBeNull();

    // 推出现有的 room.message 事件（更新后的消息，摘要为空、带撤回信息）
    const retractEvents = published.slice(beforeRetract);
    expect(retractEvents).toHaveLength(1);
    expect(retractEvents[0]).toMatchObject({
      type: "room.message",
      projectId: s.projectId,
      roomId: s.room.id,
      message: {
        id: mainCard.message.id,
        shareCard: {
          id: mainCard.card.id,
          summary: "",
          retractedAt: retracted.retractedAt,
          retractedBy: { id: s.bob.id, displayName: s.bob.displayName },
        },
      },
    });

    // 撤回后：取全文为 content: null；列表、单条消息、搜索里的摘要均为空
    const afterDetail = await context.server.inject({
      method: "GET",
      url: `/v2/room-share-cards/${mainCard.card.id}`,
      headers: s.alice.headers,
    });
    expect(afterDetail.statusCode).toBe(200);
    expect(afterDetail.json<RoomShareCardDto>()).toMatchObject({ content: null, summary: "" });

    const afterSingle = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/${mainCard.message.id}`,
      headers: s.alice.headers,
    });
    expect(afterSingle.json<RoomMessageDto>().shareCard).toMatchObject({
      id: mainCard.card.id,
      summary: "",
      retractedAt: retracted.retractedAt,
      retractedBy: { id: s.bob.id, displayName: s.bob.displayName },
    });

    const afterSearch = await context.server.inject({
      method: "GET",
      url: `/v2/rooms/${s.room.id}/messages/search?q=${encodeURIComponent("导出性能定位卡片")}`,
      headers: s.alice.headers,
    });
    expect(afterSearch.json<SearchRoomMessagesResponse>().items[0]?.shareCard?.summary).toBe("");

    // 再撤回一次（alice）：原样返回，保留原撤回人 bob 与原时间，不再推事件、不再写审计
    const againRes = await context.server.inject({
      method: "POST",
      url: `/v2/room-share-cards/${mainCard.card.id}/retract`,
      headers: s.alice.headers,
    });
    expect(againRes.statusCode).toBe(200);
    expect(againRes.json<RoomShareCardDto>()).toEqual(retracted);
    expect(published.slice(beforeRetract)).toHaveLength(1);

    const retractAudits = await context.pool.query<{ action: string }>(
      "SELECT action FROM audit_logs WHERE resource_type = 'room_share_card' AND resource_id = $1 ORDER BY created_at",
      [mainCard.card.id],
    );
    expect(retractAudits.rows.map((row) => row.action)).toEqual([
      "room_share_card.published",
      "room_share_card.retracted",
    ]);
  });
});

describe("权限边界与健康检查", () => {
  it("非项目成员不能发布、不能取全文、不能撤回（一律 404）；不存在的卡片 404", async () => {
    const s = await scene("权限");
    const created = await publishCard(s.alice, s.room.id, {}, 201);

    // 外人发布 → 404
    const outsiderPost = await context.server.inject({
      method: "POST",
      url: `/v2/rooms/${s.room.id}/share-cards`,
      headers: s.outsider.headers,
      payload: {
        clientId: `outsider-${randomUUID()}`,
        body: "",
        card: {
          kind: "excerpt",
          title: "越权",
          content: SAMPLE_EXCERPT,
          sessionLabel: "会话",
          agentKind: "codex",
          roundFrom: 1,
          roundTo: 1,
        },
      },
    });
    expect(outsiderPost.statusCode).toBe(404);

    // 外人取全文 → 404
    const outsiderGet = await context.server.inject({
      method: "GET",
      url: `/v2/room-share-cards/${created.card.id}`,
      headers: s.outsider.headers,
    });
    expect(outsiderGet.statusCode).toBe(404);

    // 外人撤回 → 404
    const outsiderRetract = await context.server.inject({
      method: "POST",
      url: `/v2/room-share-cards/${created.card.id}/retract`,
      headers: s.outsider.headers,
    });
    expect(outsiderRetract.statusCode).toBe(404);

    // 卡片仍未被撤回
    const stillActive = await context.server.inject({
      method: "GET",
      url: `/v2/room-share-cards/${created.card.id}`,
      headers: s.alice.headers,
    });
    expect(stillActive.json<RoomShareCardDto>().retractedAt).toBeNull();

    // 不存在的卡片 → 404
    const missing = "00000000-0000-4000-8000-000000000000";
    expect((await context.server.inject({ method: "GET", url: `/v2/room-share-cards/${missing}`, headers: s.alice.headers })).statusCode).toBe(404);
    expect((await context.server.inject({ method: "POST", url: `/v2/room-share-cards/${missing}/retract`, headers: s.alice.headers })).statusCode).toBe(404);
  });

  it("GET /v2/health 声明 room_share_cards_v1", async () => {
    const res = await context.server.inject({ method: "GET", url: "/v2/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json<RequirementsHealthDto>().features).toContain("room_share_cards_v1");
  });
});

describe("附言 @（人、共享 Agent、共享会话、所有人）", () => {
  it("附言 @ 人写入去重后的 mentions 且不建任务；@ 所有人不建任务；不带 mentions 时与原来一致", async () => {
    const s = await scene("附言艾特人");
    const agent = await registerAgent(context, s.bob);
    await openShare(context, s.bob, s.room.id, agent.id);
    await openSessionShare(s.bob, s.room.id, { agentId: agent.id, name: "排查会话" });

    // 不带 mentions：mentions 为空、不建任务、不推 room.run
    const beforePlain = published.length;
    const plain = await publishCard(s.alice, s.room.id, { body: "普通附言" }, 201);
    expect(plain.message.mentions).toEqual([]);
    expect(plain.message.runs).toEqual([]);
    const plainEvents = published.slice(beforePlain);
    expect(plainEvents.filter((event) => event.type === "room.message")).toHaveLength(1);
    expect(plainEvents.filter((event) => event.type === "room.run")).toEqual([]);

    // 附言 @ 人（含重复）：去重、服务端生成 label、不建任务
    const beforeUser = published.length;
    const mentionUser = await publishCard(
      s.alice,
      s.room.id,
      {
        body: `@${s.bob.displayName} 帮我看下这段排查`,
        mentions: [
          { kind: "user", id: s.bob.id },
          { kind: "user", id: s.bob.id },
        ],
      },
      201,
    );
    expect(mentionUser.message.mentions).toEqual([
      { kind: "user", id: s.bob.id, label: s.bob.displayName },
    ]);
    expect(mentionUser.message.runs).toEqual([]);
    expect(published.slice(beforeUser).filter((event) => event.type === "room.run")).toEqual([]);

    // 附言 @ 所有人：写入 everyone，不建任务（即使房间里有在线共享 Agent 与共享会话）
    const beforeAll = published.length;
    const mentionAll = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "@所有人 同步一下结论",
        mentions: [{ kind: "all" }, { kind: "all" }],
      },
      201,
    );
    expect(mentionAll.message.mentions).toEqual([{ kind: "all", id: null, label: "everyone" }]);
    expect(mentionAll.message.runs).toEqual([]);
    expect(published.slice(beforeAll).filter((event) => event.type === "room.run")).toEqual([]);
  });

  it("附言 @ 共享 Agent 与 @ 共享会话：可用建 queued、离线 / 未共享建 offline，均推 room.run；话题内沿用话题根；跨房间或不存在报 400", async () => {
    const s = await scene("附言唤起");
    const agent = await registerAgent(context, s.bob, `dev-${randomUUID()}`, "MacBook Pro");
    await openShare(context, s.bob, s.room.id, agent.id);
    const sessionShare = await openSessionShare(s.bob, s.room.id, {
      agentId: agent.id,
      name: "导出排查",
      listed: true,
    });

    // 1. 主时间线同时 @ 共享 Agent 和 @ 共享会话 → 建 2 条 queued 任务，triggerMessageId 与 threadRootId 均为本消息，推 2 条 room.run
    const before = published.length;
    const publishedMain = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "@Agent @导出排查 接着查一下",
        mentions: [
          { kind: "agent", id: agent.id },
          { kind: "session", id: sessionShare.id },
          { kind: "agent", id: agent.id },
        ],
      },
      201,
    );
    expect(publishedMain.message.mentions).toEqual([
      { kind: "agent", id: agent.id, label: agent.label },
      { kind: "session", id: sessionShare.id, label: `${s.bob.displayName}'s Codex · 导出排查` },
    ]);
    expect(publishedMain.message.runs).toHaveLength(2);
    const agentRun = publishedMain.message.runs.find((run) => run.sessionShare == null);
    const sessionRun = publishedMain.message.runs.find((run) => run.sessionShare?.id === sessionShare.id);
    expect(agentRun).toMatchObject({
      roomId: s.room.id,
      agent: { id: agent.id },
      sessionShare: null,
      triggerMessageId: publishedMain.message.id,
      threadRootId: publishedMain.message.id,
      triggeredBy: { id: s.alice.id },
      status: "queued",
      reason: null,
      reasonCode: null,
    });
    expect(sessionRun).toMatchObject({
      roomId: s.room.id,
      agent: { id: agent.id },
      sessionShare: { id: sessionShare.id, name: "导出排查" },
      triggerMessageId: publishedMain.message.id,
      threadRootId: publishedMain.message.id,
      triggeredBy: { id: s.alice.id },
      status: "queued",
      reason: null,
      reasonCode: null,
    });
    const runEvents = published.slice(before).filter((event) => event.type === "room.run");
    expect(runEvents).toHaveLength(2);
    expect(new Set(runEvents.map((event) => event.run?.id))).toEqual(new Set([agentRun?.id, sessionRun?.id]));
    expect(runEvents.every((event) => event.run?.triggerMessageId === publishedMain.message.id)).toBe(true);

    // 2. 话题里发分享卡片并 @ 共享 Agent：threadRootId 沿用话题根
    const root = await sendMessage(context, s.alice, s.room.id, { body: "先开一个话题" });
    const inThread = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "@Agent 话题里继续",
        threadRootId: root.id,
        mentions: [{ kind: "agent", id: agent.id }],
      },
      201,
    );
    expect(inThread.message.runs).toHaveLength(1);
    expect(inThread.message.runs[0]).toMatchObject({
      triggerMessageId: inThread.message.id,
      threadRootId: root.id,
      status: "queued",
    });

    // 3. 所有者离线 → offline / owner_offline
    await ageAgent(context, agent.id, 120);
    const offlineCard = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "@Agent @导出排查 离线试一下",
        mentions: [
          { kind: "agent", id: agent.id },
          { kind: "session", id: sessionShare.id },
        ],
      },
      201,
    );
    expect(offlineCard.message.runs).toHaveLength(2);
    expect(offlineCard.message.runs.every((run) => run.status === "offline" && run.reasonCode === "owner_offline")).toBe(true);

    // 4. 恢复在线但未共享 / 共享已关闭 → offline / not_shared
    const hb = await context.server.inject({
      method: "POST",
      url: `/v2/agents/${agent.id}/heartbeat`,
      headers: s.bob.headers,
      payload: { browserActive: true },
    });
    expect(hb.statusCode).toBe(200);
    const closeShare = await context.server.inject({
      method: "POST",
      url: `/v2/session-shares/${sessionShare.id}/close`,
      headers: s.bob.headers,
    });
    expect(closeShare.statusCode).toBe(200);
    const unsharedAgent = await registerAgent(context, s.bob, `dev-${randomUUID()}`, "未共享机器");
    const notSharedCard = await publishCard(
      s.alice,
      s.room.id,
      {
        body: "@未共享Agent @已关会话",
        mentions: [
          { kind: "agent", id: unsharedAgent.id },
          { kind: "session", id: sessionShare.id },
        ],
      },
      201,
    );
    expect(notSharedCard.message.runs).toHaveLength(2);
    expect(notSharedCard.message.runs.every((run) => run.status === "offline" && run.reasonCode === "not_shared")).toBe(true);

    // 5. 不存在的对象 / 跨房间共享会话 → 400
    const missingMention = await context.server.inject({
      method: "POST",
      url: `/v2/rooms/${s.room.id}/share-cards`,
      headers: s.alice.headers,
      payload: {
        clientId: `bad-mention-${randomUUID()}`,
        body: "@不存在的人",
        mentions: [{ kind: "user", id: randomUUID() }],
        card: {
          kind: "excerpt",
          title: "非法提及",
          content: SAMPLE_EXCERPT,
          sessionLabel: "会话",
          agentKind: "codex",
          roundFrom: 1,
          roundTo: 1,
        },
      },
    });
    expect(missingMention.statusCode).toBe(400);

    const req = await createRequirement(context, s.alice, s.projectId, { title: "另一个房间" });
    const otherRoomRes = await context.server.inject({
      method: "POST",
      url: `/v2/requirements/${req.id}/rooms`,
      headers: s.alice.headers,
      payload: { name: "房间二", memberIds: [s.bob.id] },
    });
    expect(otherRoomRes.statusCode).toBe(201);
    const otherRoom = otherRoomRes.json<RoomDto>();
    const foreignSession = await context.server.inject({
      method: "POST",
      url: `/v2/rooms/${otherRoom.id}/share-cards`,
      headers: s.alice.headers,
      payload: {
        clientId: `foreign-session-${randomUUID()}`,
        body: "@别的房间会话",
        mentions: [{ kind: "session", id: sessionShare.id }],
        card: {
          kind: "excerpt",
          title: "跨房间会话",
          content: SAMPLE_EXCERPT,
          sessionLabel: "会话",
          agentKind: "codex",
          roundFrom: 1,
          roundTo: 1,
        },
      },
    });
    expect(foreignSession.statusCode).toBe(400);
  });

  it("同一个 clientId 重试（顺序与并发）：合并返回已有消息，不重复建任务、不重复推 room.run", async () => {
    const s = await scene("附言重试");
    const agent = await registerAgent(context, s.bob);
    await openShare(context, s.bob, s.room.id, agent.id);
    const sessionShare = await openSessionShare(s.bob, s.room.id, {
      agentId: agent.id,
      name: "重试会话",
    });

    const clientId = `retry-mention-${randomUUID()}`;
    const mentions = [
      { kind: "agent", id: agent.id },
      { kind: "session", id: sessionShare.id },
    ];
    const first = await publishCard(s.alice, s.room.id, { clientId, body: "@Agent @重试会话", mentions }, 201);
    expect(first.message.runs).toHaveLength(2);

    // 顺序重试：200，不重复建任务，不推新事件
    const beforeRetry = published.length;
    const retry = await publishCard(s.alice, s.room.id, { clientId, body: "@Agent @重试会话", mentions }, 200);
    expect(retry.message.id).toBe(first.message.id);
    expect(retry.message.runs.map((run) => run.id)).toEqual(first.message.runs.map((run) => run.id));
    expect(published.slice(beforeRetry)).toEqual([]);

    const dbRuns = await context.pool.query<{ id: string }>(
      "SELECT id FROM agent_runs WHERE trigger_message_id = $1",
      [first.message.id],
    );
    expect(dbRuns.rows).toHaveLength(2);

    // 并发重试：两个同时到达的请求，一个 201、一个 200，数据库里只建 1 份任务
    const concurrentClientId = `concurrent-mention-${randomUUID()}`;
    const beforeConcurrent = published.length;
    const concurrent = await Promise.all([
      context.server.inject({
        method: "POST",
        url: `/v2/rooms/${s.room.id}/share-cards`,
        headers: s.alice.headers,
        payload: {
          clientId: concurrentClientId,
          body: "@Agent @重试会话 并发",
          mentions,
          card: {
            kind: "excerpt",
            title: "并发附言卡片",
            content: SAMPLE_EXCERPT,
            sessionLabel: "重试会话",
            agentKind: "codex",
            roundFrom: 1,
            roundTo: 1,
          },
        },
      }),
      context.server.inject({
        method: "POST",
        url: `/v2/rooms/${s.room.id}/share-cards`,
        headers: s.alice.headers,
        payload: {
          clientId: concurrentClientId,
          body: "@Agent @重试会话 并发",
          mentions,
          card: {
            kind: "excerpt",
            title: "并发附言卡片",
            content: SAMPLE_EXCERPT,
            sessionLabel: "重试会话",
            agentKind: "codex",
            roundFrom: 1,
            roundTo: 1,
          },
        },
      }),
    ]);
    expect(concurrent.map((res) => res.statusCode).sort()).toEqual([200, 201]);
    const firstConcurrent = concurrent[0]!.json<PublishRoomShareCardResponse>();
    const secondConcurrent = concurrent[1]!.json<PublishRoomShareCardResponse>();
    expect(firstConcurrent.message.id).toBe(secondConcurrent.message.id);
    const concurrentDbRuns = await context.pool.query<{ id: string }>(
      "SELECT id FROM agent_runs WHERE trigger_message_id = $1",
      [firstConcurrent.message.id],
    );
    expect(concurrentDbRuns.rows).toHaveLength(2);
    expect(published.slice(beforeConcurrent).filter((event) => event.type === "room.run")).toHaveLength(2);
  });
});
