import { randomUUID } from "node:crypto";
import {
  ROOM_MESSAGE_PAGE_DEFAULT_LIMIT,
  ROOM_MESSAGE_SEARCH_DEFAULT_LIMIT,
  type ListRoomMessagesQuery,
  type ListRoomMessagesResponse,
  type RoomMessageDto,
  type SearchRoomMessagesQuery,
  type SearchRoomMessagesResponse,
  type SendRoomMessageRequest,
} from "@suduo/cloud-contracts";
import type { Database } from "../../infrastructure/database.js";
import type { AgentRepository } from "../../infrastructure/rooms/agent-repository.js";
import type { RoomFileRepository } from "../../infrastructure/rooms/file-repository.js";
import type { MessageRepository } from "../../infrastructure/rooms/message-repository.js";
import type { RoomRepository } from "../../infrastructure/rooms/room-repository.js";
import type { AgentRunRepository } from "../../infrastructure/rooms/run-repository.js";
import type { SessionShareRepository } from "../../infrastructure/rooms/session-share-repository.js";
import { requiredRow, stripNul } from "../../infrastructure/rooms/sql.js";
import { ApplicationError, notFound } from "../errors.js";
import { roomEvent, type RoomEventDraft, type WithEvents } from "./events.js";
import { createRunsForMentions, resolveRoomMentions } from "./mentions.js";

export interface SendRoomMessageResult {
  message: RoomMessageDto;
  /** false = 按客户端 ID 合并到了已有消息（HTTP 200）。 */
  created: boolean;
}

/**
 * 消息（模块「消息」）：分页、搜索、发送（按客户端 ID 合并网络重试）、@ Agent 建任务。
 */
export class RoomMessageService {
  constructor(
    private readonly database: Database,
    private readonly rooms: RoomRepository,
    private readonly messages: MessageRepository,
    private readonly files: RoomFileRepository,
    private readonly agents: AgentRepository,
    private readonly runs: AgentRunRepository,
    private readonly sessionShares: SessionShareRepository,
  ) {}

  async get(roomId: string, messageId: string): Promise<RoomMessageDto> {
    await this.rooms.requireRef(roomId);
    const message = await this.messages.getByIdInRoom(roomId, messageId);
    if (message === null) throw notFound("Message");
    return message;
  }

  async list(roomId: string, query: ListRoomMessagesQuery): Promise<ListRoomMessagesResponse> {
    const room = await this.rooms.requireRef(roomId);
    if (query.threadRootId !== undefined && !(await this.messages.existsInRoom(roomId, query.threadRootId))) {
      throw notFound("Thread");
    }
    const page = await this.messages.page(roomId, {
      limit: query.limit ?? ROOM_MESSAGE_PAGE_DEFAULT_LIMIT,
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.before === undefined ? {} : { before: query.before }),
      ...(query.threadRootId === undefined ? {} : { threadRootId: query.threadRootId }),
    });
    return { ...page, lastSeq: room.lastSeq };
  }

  async search(roomId: string, query: SearchRoomMessagesQuery): Promise<SearchRoomMessagesResponse> {
    const room = await this.rooms.requireRef(roomId);
    const q = stripNul(query.q).trim();
    if (q === "") throw new ApplicationError(400, "VALIDATION_ERROR", "Search term must not be empty", { field: "q" });
    const page = await this.messages.search(roomId, {
      q,
      limit: query.limit ?? ROOM_MESSAGE_SEARCH_DEFAULT_LIMIT,
      ...(query.before === undefined ? {} : { before: query.before }),
    });
    return { ...page, lastSeq: room.lastSeq };
  }

  /**
   * 发消息（一个事务）：
   * 锁房间行 → 已有 (房间, 客户端 ID) 就返回那一条（合并，不重复建任务）→
   * 分配序号、插消息、关联文件、话题根计数 → 发送人加入（需求房间）并已读到本条 →
   * 每个 @Agent 建任务：共享开着且在线 = 排队，否则离线（离线不补跑，需求 R11）。
   * 已归档的房间照常收下（含 @ 建任务，与未归档一致）：界面对归档房间只读，能到这里的只有界面没刷新时晚到的消息；
   * 拿掉拒绝最坏只是消息进了已归档房间，人可以取消归档，够不上 ADR-0004 的红线。
   * 正文与客户端 ID 写库前去掉 NUL（见 stripNul），只含 NUL 的正文按空消息处理。
   */
  async send(actorId: string, roomId: string, raw: SendRoomMessageRequest): Promise<WithEvents<SendRoomMessageResult>> {
    const request = { ...raw, clientId: stripNul(raw.clientId), body: stripNul(raw.body) };
    if (request.clientId === "") {
      throw new ApplicationError(400, "VALIDATION_ERROR", "Client ID must not be empty", { field: "clientId" });
    }
    const outcome = await this.database.transaction(async (client) => {
      const room = await this.rooms.lock(client, roomId);
      const existingId = await this.messages.findIdByClientId(client, roomId, request.clientId);
      if (existingId !== null) {
        return { created: false as const, messageId: existingId, projectId: room.projectId };
      }
      const fileIds = [...new Set(request.fileIds ?? [])];
      if (request.body.trim() === "" && fileIds.length === 0) {
        throw new ApplicationError(400, "VALIDATION_ERROR", "Message must not be empty", { field: "body" });
      }
      const threadRootId = request.threadRootId == null
        ? null
        : await this.messages.resolveThreadRoot(client, roomId, request.threadRootId);
      if (request.threadRootId != null && threadRootId === null) {
        throw new ApplicationError(400, "VALIDATION_ERROR", "This thread is not in this room", { field: "threadRootId" });
      }
      const inRoom = await this.files.idsInRoom(client, roomId, fileIds);
      const foreign = fileIds.filter((id) => !inRoom.has(id));
      if (foreign.length > 0) {
        throw new ApplicationError(400, "VALIDATION_ERROR", "Some files do not belong to this room", { field: "fileIds", fileIds: foreign });
      }
      const mentions = await resolveRoomMentions(
        client,
        { agents: this.agents, sessionShares: this.sessionShares },
        roomId,
        request.mentions ?? [],
      );
      const seq = await this.rooms.allocateSeq(client, roomId);
      const messageId = randomUUID();
      await this.messages.insert(client, {
        id: messageId,
        roomId,
        seq,
        clientId: request.clientId,
        authorKind: "user",
        authorId: actorId,
        agentId: null,
        body: request.body,
        mentions,
        threadRootId,
      });
      await this.messages.linkFiles(client, messageId, fileIds);
      // 需求讨论、外部讨论里发言即加入（项目讨论的成员是隐式的全部用户）。
      const joined = room.kind === "requirement" || room.kind === "external"
        ? (await this.rooms.addMembers(client, roomId, [actorId])).length > 0
        : false;
      await this.rooms.recordRead(client, room, actorId, seq);
      await createRunsForMentions(
        client,
        { agents: this.agents, runs: this.runs, sessionShares: this.sessionShares },
        { roomId, messageId, threadRootId, actorId, mentions },
      );
      return { created: true as const, messageId, projectId: room.projectId, joined };
    });
    const message = requiredRow((await this.messages.getById(outcome.messageId)) ?? undefined);
    if (!outcome.created) return { value: { message, created: false }, events: [] };
    const events: RoomEventDraft[] = [roomEvent.message(outcome.projectId, message)];
    for (const run of message.runs) events.push(roomEvent.run(outcome.projectId, run));
    if (outcome.joined) events.push(roomEvent.members(await this.rooms.getRoom(roomId, null)));
    return { value: { message, created: true }, events };
  }
}
