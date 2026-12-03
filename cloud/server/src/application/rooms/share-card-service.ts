import { randomUUID } from "node:crypto";
import {
  ROOM_SHARE_CARD_EXCERPT_ROLES,
  ROOM_SHARE_CARD_SESSION_LABEL_MAX,
  ROOM_SHARE_CARD_SUMMARY_MAX,
  SHARED_ITEM_FIELD_LIMITS,
  SHARED_ITEM_MAX_BYTES,
  SHARED_ITEM_TITLE_MAX,
  type PublishRoomShareCardRequest,
  type PublishRoomShareCardResponse,
  type RoomShareCardContent,
  type RoomShareCardDto,
  type RoomShareCardExcerptContent,
  type RoomShareCardExcerptRole,
  type RoomShareCardKind,
  type RoomShareCardRoundsContent,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../../infrastructure/audit-log.js";
import type { Database } from "../../infrastructure/database.js";
import type { AgentRepository } from "../../infrastructure/rooms/agent-repository.js";
import type { MessageRepository } from "../../infrastructure/rooms/message-repository.js";
import type { RoomRepository } from "../../infrastructure/rooms/room-repository.js";
import type { AgentRunRepository } from "../../infrastructure/rooms/run-repository.js";
import type { SessionShareRepository } from "../../infrastructure/rooms/session-share-repository.js";
import type { RoomShareCardRepository } from "../../infrastructure/rooms/share-card-repository.js";
import { requiredRow } from "../../infrastructure/rooms/sql.js";
import { clean, normalizeContent } from "../ai-collab-service.js";
import { ApplicationError, notFound } from "../errors.js";
import { roomEvent, type RoomEventDraft, type WithEvents } from "./events.js";
import { createRunsForMentions, resolveRoomMentions } from "./mentions.js";

const EXCERPT_ROLES: ReadonlySet<string> = new Set<RoomShareCardExcerptRole>(ROOM_SHARE_CARD_EXCERPT_ROLES);
const SUMMARY_QUESTION_CAP = 200;

export interface PublishRoomShareCardResult {
  response: PublishRoomShareCardResponse;
  /** false = 按 `(room_id, client_id)` 合并到了已有消息与卡片（HTTP 200）。 */
  created: boolean;
}

/**
 * 讨论里的会话分享卡片（讨论与会话互通 S3a，技术设计 7.1 / 7.2）：
 * 发布（一个事务里建消息和卡片，按 clientId 合并重试）、取全文、撤回（任何项目成员可撤，推更新后的 room.message）。
 * 内容清洗、截断与大小上限全部沿用 `ai-collab-service` 的规则。
 */
export class RoomShareCardService {
  constructor(
    private readonly database: Database,
    private readonly rooms: RoomRepository,
    private readonly messages: MessageRepository,
    private readonly shareCards: RoomShareCardRepository,
    private readonly agents: AgentRepository,
    private readonly runs: AgentRunRepository,
    private readonly sessionShares: SessionShareRepository,
  ) {}

  /**
   * 发布分享卡片（一个事务）：
   * 锁房间行 → 已有 `(room_id, client_id)` 直接合并返回 200（不重复建任务）→ 解析附言 @、分配序号、
   * 插消息（正文 = 附言，可为空）与卡片 → 需求 / 外部讨论自动加入成员并已读到本条 →
   * 给 @ 到的共享 Agent / 共享会话建任务 → 写审计（不记标题与内容）→ 推 `room.message` 与 `room.run`。
   * 已归档的讨论照现有发消息的规则收下（ADR-0004）。
   */
  async publish(
    actorId: string,
    roomId: string,
    raw: PublishRoomShareCardRequest,
  ): Promise<WithEvents<PublishRoomShareCardResult>> {
    const clientId = clean(raw.clientId);
    if (clientId === "") {
      throw new ApplicationError(400, "VALIDATION_ERROR", "Client ID must not be empty", { field: "clientId" });
    }
    const body = clean(raw.body);
    if (raw.card.roundTo < raw.card.roundFrom) {
      throw new ApplicationError(400, "VALIDATION_ERROR", "roundTo must be greater than or equal to roundFrom", {
        field: "card.roundTo",
      });
    }
    const truncated: string[] = [];
    const content = normalizeRoomShareCardContent(raw.card.kind, raw.card.content, truncated);
    const sizeBytes = Buffer.byteLength(JSON.stringify(content), "utf8");
    const limit = SHARED_ITEM_MAX_BYTES.snapshot;
    if (sizeBytes > limit) {
      throw new ApplicationError(
        400,
        "VALIDATION_ERROR",
        `Share card content is ${String(sizeBytes)} bytes; the limit is ${String(limit)} bytes`,
        { sizeBytes, limit },
      );
    }
    const titleRaw = clip(clean(raw.card.title).trim(), SHARED_ITEM_TITLE_MAX, "title", truncated);
    const title = titleRaw === "" ? raw.card.kind : titleRaw;
    const sessionLabel = clip(
      clean(raw.card.sessionLabel).trim(),
      ROOM_SHARE_CARD_SESSION_LABEL_MAX,
      "sessionLabel",
      truncated,
    );
    if (sessionLabel === "") {
      throw new ApplicationError(400, "VALIDATION_ERROR", "Session label must not be empty", {
        field: "card.sessionLabel",
      });
    }
    const summary = summarizeRoomShareCard(raw.card.kind, content);

    const outcome = await this.database.transaction(async (client) => {
      const room = await this.rooms.lock(client, roomId);
      const existingMessageId = await this.messages.findIdByClientId(client, roomId, clientId);
      if (existingMessageId !== null) {
        const existingCard = await this.shareCards.findByMessageId(existingMessageId, client);
        if (existingCard === null) {
          throw new ApplicationError(
            400,
            "VALIDATION_ERROR",
            "Client ID is already used by a message without a share card",
            { field: "clientId" },
          );
        }
        return {
          created: false as const,
          messageId: existingMessageId,
          cardId: existingCard.card.id,
          projectId: room.projectId,
          joined: false,
        };
      }
      const threadRootId =
        raw.threadRootId == null
          ? null
          : await this.messages.resolveThreadRoot(client, roomId, raw.threadRootId);
      if (raw.threadRootId != null && threadRootId === null) {
        throw new ApplicationError(400, "VALIDATION_ERROR", "This thread is not in this room", {
          field: "threadRootId",
        });
      }
      const mentions = await resolveRoomMentions(
        client,
        { agents: this.agents, sessionShares: this.sessionShares },
        roomId,
        raw.mentions ?? [],
      );
      const seq = await this.rooms.allocateSeq(client, roomId);
      const messageId = randomUUID();
      const cardId = randomUUID();
      await this.messages.insert(client, {
        id: messageId,
        roomId,
        seq,
        clientId,
        authorKind: "user",
        authorId: actorId,
        agentId: null,
        body,
        mentions,
        threadRootId,
      });
      await this.shareCards.insert(client, {
        id: cardId,
        roomId,
        messageId,
        kind: raw.card.kind,
        title,
        content,
        summary,
        sizeBytes,
        sessionLabel,
        agentKind: raw.card.agentKind,
        roundFrom: raw.card.roundFrom,
        roundTo: raw.card.roundTo,
        publishedBy: actorId,
      });
      // 需求讨论、外部讨论里分享即加入（与发消息一致）。
      const joined =
        room.kind === "requirement" || room.kind === "external"
          ? (await this.rooms.addMembers(client, roomId, [actorId])).length > 0
          : false;
      await this.rooms.recordRead(client, room, actorId, seq);
      await createRunsForMentions(
        client,
        { agents: this.agents, runs: this.runs, sessionShares: this.sessionShares },
        { roomId, messageId, threadRootId, actorId, mentions },
      );
      // 审计表只追加不删：照 S11 的做法不记标题与内容，只记种类、来源 Agent、回合范围与大小。
      await insertAuditLog(client, {
        actorId,
        projectId: room.projectId,
        requirementId: room.requirementId,
        externalItemId: room.externalItemId,
        resourceType: "room_share_card",
        resourceId: cardId,
        action: "room_share_card.published",
        before: null,
        after: {
          roomId,
          messageId,
          kind: raw.card.kind,
          agentKind: raw.card.agentKind,
          roundFrom: raw.card.roundFrom,
          roundTo: raw.card.roundTo,
          sizeBytes,
        },
      });
      return { created: true as const, messageId, cardId, projectId: room.projectId, joined };
    });

    const message = requiredRow((await this.messages.getById(outcome.messageId)) ?? undefined);
    const card = requiredRow((await this.shareCards.findById(outcome.cardId)) ?? undefined).card;
    if (!outcome.created) {
      return { value: { response: { message, card }, created: false }, events: [] };
    }
    const response: PublishRoomShareCardResponse =
      truncated.length === 0 ? { message, card } : { message, card, truncatedFields: truncated };
    const events: RoomEventDraft[] = [roomEvent.message(outcome.projectId, message)];
    for (const run of message.runs) events.push(roomEvent.run(outcome.projectId, run));
    if (outcome.joined) events.push(roomEvent.members(await this.rooms.getRoom(roomId, null)));
    return { value: { response, created: true }, events };
  }

  /** 取分享卡片全文（项目成员都能取）。 */
  async get(cardId: string): Promise<RoomShareCardDto> {
    const record = await this.shareCards.findById(cardId);
    if (record === null) throw notFound("Share card");
    return record.card;
  }

  /**
   * 撤回分享卡片：项目成员都能撤，content 置空、summary 清空、记下撤回人；已撤回的原样返回。
   * 撤回后用现有的 `room.message` 推出更新后的消息（前端按消息 ID 合并，不多算未读）。
   */
  async retract(actorId: string, cardId: string): Promise<WithEvents<RoomShareCardDto>> {
    const outcome = await this.database.transaction(async (client) => {
      const locked = await this.shareCards.lock(client, cardId);
      if (locked === null) throw notFound("Share card");
      const changed = await this.shareCards.retract(client, cardId, actorId);
      if (changed) {
        await insertAuditLog(client, {
          actorId,
          projectId: locked.project_id,
          requirementId: locked.requirement_id,
          externalItemId: locked.external_item_id,
          resourceType: "room_share_card",
          resourceId: cardId,
          action: "room_share_card.retracted",
          before: null,
          after: null,
        });
      }
      return { changed, projectId: locked.project_id, messageId: locked.message_id };
    });

    const card = requiredRow((await this.shareCards.findById(cardId)) ?? undefined).card;
    if (!outcome.changed) return { value: card, events: [] };
    const message = requiredRow((await this.messages.getById(outcome.messageId)) ?? undefined);
    return {
      value: card,
      events: [roomEvent.message(outcome.projectId, message)],
    };
  }
}

/**
 * 按种类规整分享卡片内容：只留约定的字段；字符串去掉 NUL、孤立代理字符换成 U+FFFD；超长的截断并记在 `truncated`。
 * `rounds` 复用会话快照（`SnapshotContent`）规整；`excerpt` 规整 `{ text, roundIndex, role }`。
 */
export function normalizeRoomShareCardContent(
  kind: RoomShareCardKind,
  raw: unknown,
  truncated: string[] = [],
): RoomShareCardContent {
  if (kind === "rounds") {
    return normalizeContent("snapshot", raw, truncated) as RoomShareCardRoundsContent;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Invalid content", { field: "content" });
  }
  const value = raw as Record<string, unknown>;
  const rawText = value["text"];
  if (typeof rawText !== "string") {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Invalid content.text", { field: "content.text" });
  }
  const roundIndex = value["roundIndex"];
  if (typeof roundIndex !== "number" || !Number.isSafeInteger(roundIndex) || roundIndex < 1) {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Invalid content.roundIndex", {
      field: "content.roundIndex",
    });
  }
  const role = value["role"];
  if (typeof role !== "string" || !EXCERPT_ROLES.has(role)) {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Invalid content.role", { field: "content.role" });
  }
  const content: RoomShareCardExcerptContent = {
    text: clip(clean(rawText), SHARED_ITEM_FIELD_LIMITS.text, "content.text", truncated),
    roundIndex,
    role: role as RoomShareCardExcerptRole,
  };
  return content;
}

/**
 * 服务端生成摘要（合计不超过 `ROOM_SHARE_CARD_SUMMARY_MAX` = 500 字符）：
 * - `rounds`：取第一轮的问题加回答开头（问题与回答用换行隔开）；
 * - `excerpt`：取 `text` 开头。
 */
export function summarizeRoomShareCard(kind: RoomShareCardKind, content: RoomShareCardContent): string {
  if (kind === "excerpt") {
    const excerpt = content as RoomShareCardExcerptContent;
    return truncateSummary(compactWhitespace(excerpt.text), ROOM_SHARE_CARD_SUMMARY_MAX);
  }
  const rounds = (content as RoomShareCardRoundsContent).rounds;
  const first = rounds[0];
  if (first === undefined) return "";
  const question = compactWhitespace(first.userText);
  const answer = compactWhitespace(first.answer ?? "");
  if (question === "" && answer === "") return "";
  if (answer === "") return truncateSummary(question, ROOM_SHARE_CARD_SUMMARY_MAX);
  if (question === "") return truncateSummary(answer, ROOM_SHARE_CARD_SUMMARY_MAX);
  const qLen = Array.from(question).length;
  const aLen = Array.from(answer).length;
  if (qLen + 1 + aLen <= ROOM_SHARE_CARD_SUMMARY_MAX) return `${question}\n${answer}`;
  const qLimit = Math.max(SUMMARY_QUESTION_CAP, ROOM_SHARE_CARD_SUMMARY_MAX - aLen - 1);
  const qPart = truncateSummary(question, qLimit);
  const aLimit = Math.max(1, ROOM_SHARE_CARD_SUMMARY_MAX - Array.from(qPart).length - 1);
  const aPart = truncateSummary(answer, aLimit);
  return `${qPart}\n${aPart}`;
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function truncateSummary(value: string, max: number): string {
  const characters = Array.from(value);
  if (characters.length <= max) return value;
  return `${characters.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** 超长截断（按字符，不切开代理对），加「…」并记下字段。 */
function clip(value: string, max: number, field: string, truncated: string[]): string {
  const characters = Array.from(value);
  if (characters.length <= max) return value;
  truncated.push(field);
  return `${characters.slice(0, Math.max(0, max - 1)).join("")}…`;
}
