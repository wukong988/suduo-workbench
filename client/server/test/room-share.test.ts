import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  RoomShareCardDraft,
  RuntimeEventDraft,
  StartThreadResult,
  StartTurnResult,
} from "@suduo/client-contracts";
import {
  SHARED_ITEM_MAX_BYTES,
  type PublishRoomShareCardRequest,
  type PublishRoomShareCardResponse,
  type RoomDto,
  type RoomShareCardDto,
  type RoomShareCardExcerptContent,
  type RoomShareCardRoundsContent,
} from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { RoomShareService, type RoomShareRemote } from "../src/application/collab/room-share-service.js";
import type { ProjectedRound } from "../src/application/context/session-projection.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { DEV, PM } from "./helpers/fake-requirements-remote.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * 讨论与会话互通 S3b：会话内容手动分享到讨论的预览、发布、本机路由与 remote-client 三个方法。
 */

const temporaryPaths: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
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

function makeRound(patch: Partial<ProjectedRound>): ProjectedRound {
  return {
    index: 1,
    seq: 1,
    startedAt: 1_700_000_000_000,
    userText: "",
    attachmentCount: 0,
    status: "completed",
    error: null,
    answer: null,
    commands: [],
    tools: [],
    files: [],
    webSearches: [],
    ...patch,
  };
}

function makeRoom(id: string, projectId: string, name: string): RoomDto {
  return {
    id,
    projectId,
    kind: "project_default",
    name,
    requirement: null,
    lastSeq: 1,
    archivedAt: null,
    createdBy: PM,
    createdAt: "2026-12-01T00:00:00.000Z",
    memberCount: 2,
    viewer: { joined: true, lastReadSeq: 0, unreadCount: 0, mentionCount: 0 },
    lastMessage: null,
  };
}

function makePublishedResponse(roomId: string, input: PublishRoomShareCardRequest): PublishRoomShareCardResponse {
  const card: RoomShareCardDto = {
    id: "card-1",
    roomId,
    messageId: "msg-1",
    kind: input.card.kind,
    title: input.card.title,
    sessionLabel: input.card.sessionLabel,
    agentKind: input.card.agentKind,
    roundFrom: input.card.roundFrom,
    roundTo: input.card.roundTo,
    summary: "摘要",
    sizeBytes: Buffer.byteLength(JSON.stringify(input.card.content), "utf8"),
    publishedBy: DEV,
    publishedAt: "2026-12-02T02:00:00.000Z",
    retractedAt: null,
    retractedBy: null,
    content: input.card.content,
  };
  return {
    message: {
      id: "msg-1",
      roomId,
      seq: 2,
      clientId: input.clientId,
      authorKind: "user",
      author: DEV,
      agent: null,
      sessionShare: null,
      shareCard: {
        id: card.id,
        kind: card.kind,
        title: card.title,
        sessionLabel: card.sessionLabel,
        agentKind: card.agentKind,
        roundFrom: card.roundFrom,
        roundTo: card.roundTo,
        summary: card.summary,
        publishedBy: card.publishedBy,
        retractedAt: null,
        retractedBy: null,
      },
      body: input.body,
      mentions: [],
      threadRootId: input.threadRootId ?? null,
      files: [],
      thread: null,
      runs: [],
      createdAt: "2026-12-02T02:00:00.000Z",
    },
    card,
  };
}

function setup() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());

  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const project = projects.create({ name: "订单中心", rootPath: "/work/shop", rootPathKey: "/work/shop" });

  const mainReq = sessions.create({ projectId: project.id, title: "导出接口", state: "active", agentId: "claude-code", locale: "zh-CN" });
  const mainEn = sessions.create({ projectId: project.id, title: "Export API", state: "active", agentId: "codex", locale: "en" });
  const continued = sessions.create({
    projectId: project.id,
    title: "续接会话",
    state: "active",
    agentId: "codex",
    graph: { parentSessionId: mainReq.id, rootSessionId: mainReq.id, relation: "continue" },
  });
  const localOnly = sessions.create({ projectId: project.id, title: "本地会话", state: "active", agentId: "codex" });
  const delegated = sessions.create({
    projectId: project.id,
    title: "委派子会话",
    state: "active",
    agentId: "codex",
    graph: { parentSessionId: mainReq.id, rootSessionId: mainReq.id, relation: "delegate" },
  });
  const reviewer = sessions.create({
    projectId: project.id,
    title: "评审会话",
    state: "active",
    agentId: "codex",
    graph: { parentSessionId: mainReq.id, rootSessionId: mainReq.id, relation: "review" },
  });
  const roomTask = sessions.create({ projectId: project.id, title: "房间任务", kind: "room_task", state: "active", agentId: "codex" });

  const remoteProjectOf = new Map<string, string>([
    [mainReq.id, "proj-1"],
    [mainEn.id, "proj-1"],
    [continued.id, "proj-1"],
    [delegated.id, "proj-1"],
    [reviewer.id, "proj-1"],
    [roomTask.id, "proj-1"],
  ]);
  const rounds = new Map<string, ProjectedRound[]>();
  const rooms = new Map<string, RoomDto>([
    ["room-1", makeRoom("room-1", "proj-1", "订单中心")],
    ["room-other", makeRoom("room-other", "proj-other", "别的项目")],
  ]);
  const publishedCalls: Array<{ roomId: string; input: PublishRoomShareCardRequest }> = [];
  const remote: RoomShareRemote = {
    async getRoom(roomId) {
      const found = rooms.get(roomId);
      if (!found) throw new ApiError(404, "NOT_FOUND", "room not found");
      return found;
    },
    async publishRoomShareCard(roomId, input) {
      publishedCalls.push({ roomId, input });
      return makePublishedResponse(roomId, input);
    },
  };

  const service = new RoomShareService({
    sessions,
    remoteProjectOf: (sessionId) => remoteProjectOf.get(sessionId) ?? null,
    sessionRoot: () => "/work/shop",
    rounds: (sessionId) => rounds.get(sessionId) ?? [],
    remote,
    home: "/Users/sue",
  });

  return {
    mainReq,
    mainEn,
    continued,
    localOnly,
    delegated,
    reviewer,
    roomTask,
    rounds,
    rooms,
    publishedCalls,
    service,
  };
}

describe("RoomShareService 预览", () => {
  it("rounds / message / excerpt 三种 kind、withProcess 开关、换路径与中英标题", () => {
    const h = setup();
    h.rounds.set(h.mainReq.id, [
      makeRound({
        index: 1,
        userText: "查一下 /work/shop/src/export.ts",
        answer: "问题在 /work/shop/src/export.ts，参考 /Users/sue/notes.md",
        files: [{ path: "/work/shop/src/export.ts", kind: "update", diff: "" }],
        commands: [{ command: "cat /work/shop/src/export.ts", exitCode: 0, output: "" }],
        startedAt: 1001,
      }),
      makeRound({
        index: 2,
        userText: "加上分页",
        answer: "改好了",
        files: [{ path: "/work/shop/src/pager.ts", kind: "add", diff: "" }],
        commands: [{ command: "pnpm test", exitCode: 0, output: "" }],
        startedAt: 1002,
      }),
      makeRound({
        index: 3,
        userText: "再补个测试",
        answer: "测试全绿",
        startedAt: 1003,
      }),
    ]);

    // 1) rounds + withProcess=false：只带问题与回答，不含 files / commands；本机路径已替换。
    const withoutProcess = h.service.preview(h.mainReq.id, { kind: "rounds", rounds: [1, 2, 3], withProcess: false });
    expect(withoutProcess.card.kind).toBe("rounds");
    expect(withoutProcess.card.title).toBe("导出接口 第 1–3 轮");
    expect(withoutProcess.card.sessionLabel).toBe("导出接口");
    expect(withoutProcess.card.agentKind).toBe("claude-code");
    expect(withoutProcess.card.roundFrom).toBe(1);
    expect(withoutProcess.card.roundTo).toBe(3);
    expect(withoutProcess.limitBytes).toBe(SHARED_ITEM_MAX_BYTES.snapshot);
    expect(withoutProcess.sizeBytes).toBeGreaterThan(0);
    expect(withoutProcess.secretHits).toEqual([]);
    const contentNoProc = withoutProcess.card.content as RoomShareCardRoundsContent;
    expect(contentNoProc.rounds).toHaveLength(3);
    expect(contentNoProc.rounds[0]!.userText).toBe("查一下 src/export.ts");
    expect(contentNoProc.rounds[0]!.answer).toBe("问题在 src/export.ts，参考 ~/notes.md");
    expect(contentNoProc.rounds[0]!.files).toEqual([]);
    expect(contentNoProc.rounds[0]!.commands).toEqual([]);

    // 2) rounds + withProcess=true：带上 files 和 commands（同样换路径）。
    const withProcess = h.service.preview(h.mainReq.id, { kind: "rounds", rounds: [1, 2], withProcess: true });
    const contentProc = withProcess.card.content as RoomShareCardRoundsContent;
    expect(contentProc.rounds[0]!.files).toEqual(["src/export.ts"]);
    expect(contentProc.rounds[0]!.commands).toEqual([{ command: "cat src/export.ts", exitCode: 0 }]);
    expect(contentProc.rounds[1]!.files).toEqual(["src/pager.ts"]);

    // 3) message：单轮，card.kind 为 rounds，roundFrom=roundTo=2。
    const msgPreview = h.service.preview(h.mainReq.id, { kind: "message", roundIndex: 2, withProcess: true });
    expect(msgPreview.card.kind).toBe("rounds");
    expect(msgPreview.card.title).toBe("导出接口 第 2 轮");
    expect(msgPreview.card.roundFrom).toBe(2);
    expect(msgPreview.card.roundTo).toBe(2);
    expect((msgPreview.card.content as RoomShareCardRoundsContent).rounds).toHaveLength(1);
    expect((msgPreview.card.content as RoomShareCardRoundsContent).rounds[0]!.files).toEqual(["src/pager.ts"]);

    // 4) excerpt：选中的一段，text 换路径，中英文标题随会话语言。
    const excerptPreview = h.service.preview(h.mainReq.id, {
      kind: "excerpt",
      roundIndex: 1,
      role: "agent",
      text: "关键路径是 /work/shop/src/export.ts 和 /Users/sue/.config",
    });
    expect(excerptPreview.card.kind).toBe("excerpt");
    expect(excerptPreview.card.title).toBe("导出接口 的一段回答");
    expect(excerptPreview.card.roundFrom).toBe(1);
    expect(excerptPreview.card.roundTo).toBe(1);
    expect(excerptPreview.card.content as RoomShareCardExcerptContent).toEqual({
      text: "关键路径是 src/export.ts 和 ~/.config",
      roundIndex: 1,
      role: "agent",
    });

    // 英文会话按英文生成标题。
    h.rounds.set(h.mainEn.id, [makeRound({ index: 1, userText: "q1", answer: "a1" }), makeRound({ index: 2, userText: "q2", answer: "a2" })]);
    const enRounds = h.service.preview(h.mainEn.id, { kind: "rounds", rounds: [1, 2], withProcess: false });
    expect(enRounds.card.title).toBe("Export API — Rounds 1–2");
    const enExcerpt = h.service.preview(h.mainEn.id, { kind: "excerpt", roundIndex: 1, role: "user", text: "hello" });
    expect(enExcerpt.card.title).toBe("Question excerpt from Export API");

    // continue 关系也是主会话，允许预览。
    h.rounds.set(h.continued.id, [makeRound({ index: 1, userText: "继续", answer: "好" })]);
    expect(h.service.preview(h.continued.id, { kind: "message", roundIndex: 1, withProcess: false }).card.roundFrom).toBe(1);
  });

  it("疑似密钥命中：返回 secretHits，不拦截预览", () => {
    const h = setup();
    const preview = h.service.preview(h.mainReq.id, {
      kind: "excerpt",
      roundIndex: 1,
      role: "agent",
      text: "临时测试用了 sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    });
    expect(preview.secretHits).toHaveLength(1);
    expect(preview.secretHits[0]).toMatchObject({ field: "text", kind: "openai-key" });
    expect(preview.secretHits[0]!.excerpt).not.toContain("abcdefghijklmnop");
  });

  it("超过大小上限：预览阶段直接报 400 并写清大小与上限", () => {
    const h = setup();
    // 100 轮 × 每轮 20_000 字节问题 + 20_000 字节回答 ≈ 4 MB > 1.5 MB 上限。
    const big = "a".repeat(20_000);
    h.rounds.set(
      h.mainReq.id,
      Array.from({ length: 100 }, (_, i) => makeRound({ index: i + 1, userText: big, answer: big })),
    );
    const indexes = Array.from({ length: 100 }, (_, i) => i + 1);
    try {
      h.service.preview(h.mainReq.id, { kind: "rounds", rounds: indexes, withProcess: false });
      expect.unreachable("should reject oversized preview");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiErr = error as ApiError;
      expect(apiErr.statusCode).toBe(400);
      expect(apiErr.message).toContain("KB");
      expect(apiErr.message).toContain(String(Math.floor(SHARED_ITEM_MAX_BYTES.snapshot / 1024)));
    }
  });

  it("非主会话或未关联远程项目的会话：预览与发布都报 400", async () => {
    const h = setup();
    for (const session of [h.delegated, h.reviewer, h.roomTask, h.localOnly]) {
      expect(() =>
        h.service.preview(session.id, { kind: "excerpt", roundIndex: 1, role: "agent", text: "hi" }),
      ).toThrowError(ApiError);
      try {
        h.service.preview(session.id, { kind: "excerpt", roundIndex: 1, role: "agent", text: "hi" });
      } catch (error) {
        expect((error as ApiError).statusCode).toBe(400);
      }
      await expect(
        h.service.publish(session.id, {
          roomId: "room-1",
          clientId: "c-1",
          body: "",
          card: {
            kind: "excerpt",
            title: "t",
            content: { text: "hi", roundIndex: 1, role: "agent" },
            sessionLabel: session.title,
            agentKind: session.agentId,
            roundFrom: 1,
            roundTo: 1,
          },
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    }
  });
});

describe("RoomShareService 发布与本机路由", () => {
  it("目标讨论不在会话所属项目时报错 400，不调用 publishRoomShareCard", async () => {
    const h = setup();
    const card: RoomShareCardDraft = {
      kind: "excerpt",
      title: "导出接口 的一段回答",
      content: { text: "结论", roundIndex: 1, role: "agent" },
      sessionLabel: "导出接口",
      agentKind: "claude-code",
      roundFrom: 1,
      roundTo: 1,
    };
    await expect(
      h.service.publish(h.mainReq.id, { roomId: "room-other", clientId: "c-1", body: "附言", card }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(h.publishedCalls).toHaveLength(0);
  });

  it("正常发布：发之前再换一次路径（幂等），转发 clientId / body / threadRootId / card 并返回云端回包", async () => {
    const h = setup();
    const card: RoomShareCardDraft = {
      kind: "rounds",
      title: "关于 /work/shop/src/a.ts 的排查",
      content: {
        rounds: [
          {
            userText: "看 /Users/sue/secret.txt",
            answer: "见 /work/shop/src/a.ts",
            files: ["/work/shop/src/a.ts"],
            commands: [{ command: "cat /work/shop/src/a.ts", exitCode: 0 }],
            startedAt: 1000,
          },
        ],
      },
      sessionLabel: "导出接口",
      agentKind: "claude-code",
      roundFrom: 1,
      roundTo: 1,
    };
    const response = await h.service.publish(h.mainReq.id, {
      roomId: "room-1",
      threadRootId: "thread-root-1",
      body: "大家看下这个结论",
      clientId: "client-key-1",
      card,
    });
    expect(h.publishedCalls).toHaveLength(1);
    const forwarded = h.publishedCalls[0]!;
    expect(forwarded.roomId).toBe("room-1");
    expect(forwarded.input).toEqual({
      clientId: "client-key-1",
      body: "大家看下这个结论",
      threadRootId: "thread-root-1",
      card: {
        kind: "rounds",
        title: "关于 src/a.ts 的排查",
        content: {
          rounds: [
            {
              userText: "看 ~/secret.txt",
              answer: "见 src/a.ts",
              files: ["src/a.ts"],
              commands: [{ command: "cat src/a.ts", exitCode: 0 }],
              startedAt: 1000,
            },
          ],
        },
        sessionLabel: "导出接口",
        agentKind: "claude-code",
        roundFrom: 1,
        roundTo: 1,
      },
    });
    expect(response.card.id).toBe("card-1");
    expect(response.message.threadRootId).toBe("thread-root-1");
    expect("mentions" in forwarded.input).toBe(false);
  });

  it("附言带 mentions 时原样转发给云端；不传时不带 mentions 字段", async () => {
    const h = setup();
    const card: RoomShareCardDraft = {
      kind: "excerpt",
      title: "导出接口 的一段回答",
      content: { text: "结论", roundIndex: 1, role: "agent" },
      sessionLabel: "导出接口",
      agentKind: "claude-code",
      roundFrom: 1,
      roundTo: 1,
    };
    const mentions = [
      { kind: "user" as const, id: "u-1" },
      { kind: "agent" as const, id: "a-1" },
      { kind: "session" as const, id: "ss-1" },
      { kind: "all" as const },
    ];
    await h.service.publish(h.mainReq.id, {
      roomId: "room-1",
      clientId: "client-key-mentions",
      body: "@王五 @小王的Codex @导出接口 @所有人 请看",
      mentions,
      card,
    });
    expect(h.publishedCalls).toHaveLength(1);
    expect(h.publishedCalls[0]!.input.mentions).toEqual(mentions);

    await h.service.publish(h.mainReq.id, {
      roomId: "room-1",
      clientId: "client-key-no-mentions",
      body: "没有 @",
      card,
    });
    expect(h.publishedCalls).toHaveLength(2);
    expect("mentions" in h.publishedCalls[1]!.input).toBe(false);
  });

  it("本机 HTTP 路由：preview 无需幂等键，publish 要求 Idempotency-Key 与 loopback origin 且幂等重放", async () => {
    const h = setup();
    h.rounds.set(h.mainReq.id, [makeRound({ index: 1, userText: "问", answer: "答" })]);
    const ctx = createMinimalHttpContext(new IdleRuntime(), { roomShare: h.service });
    closers.push(() => ctx.close());

    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };

    // 跨源写请求被 LoopbackGuard 拦截。
    const badOrigin = await ctx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${h.mainReq.id}/room-share/preview`,
      headers: { host: "127.0.0.1:8787", origin: "https://evil.example" },
      payload: { kind: "message", roundIndex: 1, withProcess: false },
    });
    expect(badOrigin.statusCode).toBe(403);

    // 预览成功。
    const preview = await ctx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${h.mainReq.id}/room-share/preview`,
      headers,
      payload: { kind: "message", roundIndex: 1, withProcess: false },
    });
    expect(preview.statusCode).toBe(200);
    const previewBody = preview.json() as { card: RoomShareCardDraft };
    expect(previewBody.card.title).toBe("导出接口 第 1 轮");

    // 发布缺少 Idempotency-Key 报 400。
    const noKey = await ctx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${h.mainReq.id}/room-share/publish`,
      headers,
      payload: { roomId: "room-1", clientId: "c-http-1", body: "", card: previewBody.card },
    });
    expect(noKey.statusCode).toBe(400);

    // 带 Idempotency-Key 发布成功，重复请求走幂等重放不二次调云端。
    const pubPayload = { roomId: "room-1", clientId: "c-http-1", body: "附言", card: previewBody.card };
    const pub1 = await ctx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${h.mainReq.id}/room-share/publish`,
      headers: { ...headers, "idempotency-key": "idem-pub-1" },
      payload: pubPayload,
    });
    expect(pub1.statusCode).toBe(201);
    expect(pub1.json()).toMatchObject({ card: { id: "card-1" } });
    expect(h.publishedCalls).toHaveLength(1);

    const pub2 = await ctx.server.inject({
      method: "POST",
      url: `/api/v1/sessions/${h.mainReq.id}/room-share/publish`,
      headers: { ...headers, "idempotency-key": "idem-pub-1" },
      payload: pubPayload,
    });
    expect(pub2.statusCode).toBe(201);
    expect(h.publishedCalls).toHaveLength(1);
  });
});

describe("RequirementsRemoteClient 分享卡片三个方法", () => {
  it("publishRoomShareCard / getRoomShareCard / retractRoomShareCard 路径、方法、请求体与鉴权头正确", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-remote-share-card-"));
    temporaryPaths.push(dir);
    const baseUrl = "https://requirements.test";
    const settings = new RequirementsSettingsStore(dir, baseUrl);
    const credentials = new RequirementsCredentialStore(dir);
    credentials.save({
      baseUrl,
      accessToken: "tok-share",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      user: { id: DEV.id, displayName: DEV.displayName, loginName: "dev", createdAt: "2026-12-01T00:00:00.000Z" },
    });
    const recorded: Array<{ method: string; path: string; body: string | null; contentType: string | null; auth: string | null }> = [];
    const client = new RequirementsRemoteClient(settings, credentials, async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const headers = new Headers(init?.headers);
      recorded.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        body: typeof init?.body === "string" ? init.body : null,
        contentType: headers.get("content-type"),
        auth: headers.get("authorization"),
      });
      return new Response(JSON.stringify({ ok: true, id: "card-9" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const req: PublishRoomShareCardRequest = {
      clientId: "c-9",
      body: "附言",
      threadRootId: null,
      card: {
        kind: "excerpt",
        title: "标题",
        content: { text: "原文", roundIndex: 1, role: "agent" },
        sessionLabel: "导出接口",
        agentKind: "codex",
        roundFrom: 1,
        roundTo: 1,
      },
    };
    await client.publishRoomShareCard("room-9", req);
    await client.getRoomShareCard("card-9");
    await client.retractRoomShareCard("card-9");

    expect(recorded).toEqual([
      {
        method: "POST",
        path: "/v2/rooms/room-9/share-cards",
        body: JSON.stringify(req),
        contentType: "application/json",
        auth: "Bearer tok-share",
      },
      {
        method: "GET",
        path: "/v2/room-share-cards/card-9",
        body: null,
        contentType: null,
        auth: "Bearer tok-share",
      },
      {
        method: "POST",
        path: "/v2/room-share-cards/card-9/retract",
        body: null,
        contentType: null,
        auth: "Bearer tok-share",
      },
    ]);
  });
});
