import { afterEach, describe, expect, it } from "vitest";
import type { JsonValue, MessageRoomSourceDto, RuntimeInput, RuntimeRegistry } from "@suduo/client-contracts";
import { parseRoomHandle, roomHandles } from "../src/application/context/room-handles.js";
import type { EventLedger } from "../src/application/event-ledger.js";
import { MessageService } from "../src/application/message-service.js";
import type { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

/** 讨论句柄解析与发消息提示（讨论与会话互通 S2a）。 */

const ROOM_ID = "11111111-2222-3333-4444-555555555555";
const THREAD_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const MESSAGE_ID = "99999999-8888-7777-6666-555555555555";

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function setup(metadata: JsonValue, locale: "zh-CN" | "en" = "zh-CN") {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const project = projects.create({ name: "p", rootPath: "/tmp/suduo-room-handles", rootPathKey: "/tmp/suduo-room-handles" });
  const session = sessions.create({ projectId: project.id, title: "需求会话", state: "active", locale });
  threads.attach({
    sessionId: session.id,
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-1" },
    role: "primary",
    ordinal: 0,
    primary: true,
    metadata,
  });
  const inputs: RuntimeInput[][] = [];
  const appended: JsonValue[] = [];
  const runtimes = {
    get: () => ({
      startTurn: async (input: { input: RuntimeInput[] }) => {
        inputs.push(input.input);
        return { turnRef: { threadId: "thread-1", turnId: "turn-1" }, acceptedAt: 1 };
      },
    }),
  } as unknown as RuntimeRegistry;
  const service = new MessageService(
    projects,
    sessions,
    threads,
    runtimes,
    { ensureReadyOrRebuild: async () => null } as unknown as RuntimeSupervisor,
    {
      append: (input: { event: { payload: JsonValue } }) => {
        appended.push(input.event.payload);
        return { seq: 1 };
      },
    } as unknown as EventLedger,
    null,
  );
  const text = `看下 [讨论 · 订单中心 · 导出分页](suduo://room/${ROOM_ID}/thread/${THREAD_ID})`;
  return { service, session, inputs, appended, text };
}

describe("讨论句柄", () => {
  it("parseRoomHandle 认三种句柄（不分大小写），拒绝非法格式", () => {
    expect(parseRoomHandle(`SUDUO://ROOM/${ROOM_ID.toUpperCase()}`)).toEqual({
      kind: "room",
      roomId: ROOM_ID,
      uri: `suduo://room/${ROOM_ID}`,
    });
    expect(parseRoomHandle(`  suduo://room/${ROOM_ID}/THREAD/${THREAD_ID.toUpperCase()}  `)).toEqual({
      kind: "thread",
      roomId: ROOM_ID,
      threadRootId: THREAD_ID,
      uri: `suduo://room/${ROOM_ID}/thread/${THREAD_ID}`,
    });
    expect(parseRoomHandle(`suduo://room/${ROOM_ID}/Message/${MESSAGE_ID}`)).toEqual({
      kind: "message",
      roomId: ROOM_ID,
      messageId: MESSAGE_ID,
      uri: `suduo://room/${ROOM_ID}/message/${MESSAGE_ID}`,
    });
    expect(parseRoomHandle("suduo://room/not-a-uuid")).toBeNull();
    expect(parseRoomHandle(`suduo://room/${ROOM_ID}/thread/not-a-uuid`)).toBeNull();
    expect(parseRoomHandle(`suduo://room/${ROOM_ID}/other/${THREAD_ID}`)).toBeNull();
    expect(parseRoomHandle(`suduo://session/${ROOM_ID}`)).toBeNull();
    expect(parseRoomHandle("")).toBeNull();
  });

  it("roomHandles 从文字段认出三种句柄，不分大小写、按出现顺序去重，忽略非文字段与坏路径", () => {
    const found = roomHandles([
      {
        type: "text",
        text: [
          `先看 [话题](SUDUO://ROOM/${ROOM_ID.toUpperCase()}/THREAD/${THREAD_ID.toUpperCase()})`,
          `再看 [消息](suduo://room/${ROOM_ID}/message/${MESSAGE_ID})`,
          `重复 suduo://room/${ROOM_ID}/thread/${THREAD_ID}`,
          `整个房间 suduo://room/${ROOM_ID}`,
          `坏路径 suduo://room/${ROOM_ID}/thread/not-a-uuid`,
          `未知段 suduo://room/${ROOM_ID}/files/${MESSAGE_ID}`,
        ].join(" "),
      },
      { type: "image-url", url: `suduo://room/${ROOM_ID}` },
      { type: "text", text: `重复房间 SUDUO://ROOM/${ROOM_ID.toUpperCase()}` },
    ]);
    expect(found).toEqual([
      { kind: "thread", roomId: ROOM_ID, threadRootId: THREAD_ID, uri: `suduo://room/${ROOM_ID}/thread/${THREAD_ID}` },
      { kind: "message", roomId: ROOM_ID, messageId: MESSAGE_ID, uri: `suduo://room/${ROOM_ID}/message/${MESSAGE_ID}` },
      { kind: "room", roomId: ROOM_ID, uri: `suduo://room/${ROOM_ID}` },
    ]);
  });

  it("消息里有讨论句柄、线程有 suduo_room_read：给 Agent 附提示，账本里照原样", async () => {
    const context = setup({ suDuoToolChannel: "mcp", suDuoTools: ["suduo_requirement_get", "suduo_room_read"] });
    await context.service.send(context.session.id, { content: [{ type: "text", text: context.text }] }, "k1");
    expect(context.inputs[0]).toHaveLength(2);
    expect(context.inputs[0]?.[0]).toEqual({ type: "text", text: context.text });
    expect(context.inputs[0]?.[1]).toEqual({
      type: "text",
      text: "（这条消息里的 suduo://room/... 是讨论里的内容：需要时用 SuDuo 的 suduo_room_read 工具按句柄读取，先看默认视图，不要当网址打开。）",
    });
    expect(JSON.stringify(context.appended)).not.toContain("suduo_room_read");
  });

  it("老会话线程只有 suduo_session_read（续接升级补上 suduo_room_read）：同样附提示", async () => {
    const context = setup({ suDuoToolChannel: "mcp", suDuoTools: ["suduo_session_read"] });
    await context.service.send(context.session.id, { content: [{ type: "text", text: context.text }] }, "k1");
    expect(context.inputs[0]).toHaveLength(2);
  });

  it("英文会话附英文提示", async () => {
    const context = setup({ suDuoToolChannel: "mcp", suDuoTools: ["suduo_room_read"] }, "en");
    await context.service.send(context.session.id, { content: [{ type: "text", text: context.text }] }, "k1");
    expect(context.inputs[0]?.[1]).toEqual({
      type: "text",
      text: "(The suduo://room/... links in this message refer to content in a discussion room. When you need it, read it by handle with SuDuo's suduo_room_read tool, starting with the default view; don't open them as URLs.)",
    });
  });

  it("线程没有 suduo_room_read、消息没讨论句柄、或带 roomSource：不附提示", async () => {
    const noTool = setup({ suDuoToolChannel: "mcp", suDuoTools: ["suduo_requirement_get"] });
    await noTool.service.send(noTool.session.id, { content: [{ type: "text", text: noTool.text }] }, "k1");
    expect(noTool.inputs[0]).toHaveLength(1);

    const plain = setup({ suDuoToolChannel: "mcp", suDuoTools: ["suduo_room_read"] });
    await plain.service.send(plain.session.id, { content: [{ type: "text", text: "普通消息" }] }, "k1");
    expect(plain.inputs[0]).toHaveLength(1);

    const fromRoom = setup({ suDuoToolChannel: "mcp", suDuoTools: ["suduo_room_read"] });
    const roomSource: MessageRoomSourceDto = {
      kind: "room",
      roomId: ROOM_ID,
      roomName: "订单中心",
      threadRootId: THREAD_ID,
      messageId: MESSAGE_ID,
      runId: "run-1",
      author: { id: "u-1", displayName: "小王" },
      byOwner: false,
      request: "帮我改分页",
    };
    await fromRoom.service.send(
      fromRoom.session.id,
      { content: [{ type: "text", text: `话题句柄：suduo://room/${ROOM_ID}/thread/${THREAD_ID}` }] },
      "k1",
      { roomSource },
    );
    expect(fromRoom.inputs[0]).toHaveLength(1);
  });
});
