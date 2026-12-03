import type {
  PublishRoomShareRequest,
  RoomShareCardDraft,
  RoomSharePreviewDto,
  RoomSharePreviewRequest,
} from "@suduo/client-contracts";
import {
  ROOM_SHARE_CARD_EXCERPT_ROLES,
  ROOM_SHARE_CARD_KINDS,
  ROOM_SHARE_CARD_SESSION_LABEL_MAX,
  SHARED_ITEM_FIELD_LIMITS,
  SHARED_ITEM_MAX_BYTES,
  SHARED_ITEM_TITLE_MAX,
  type PublishRoomShareCardRequest,
  type PublishRoomShareCardResponse,
  type RoomDto,
  type RoomMentionInput,
  type RoomShareCardContent,
  type RoomShareCardExcerptContent,
  type RoomShareCardExcerptRole,
  type RoomShareCardKind,
  type RoomShareCardRoundsContent,
} from "@suduo/cloud-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import type { SessionRecord } from "../../infrastructure/db/repositories/session-repository.js";
import { ApiError } from "../api-error.js";
import type { ProjectedRound } from "../context/session-projection.js";
import { isMainSession } from "../room-agent/session-shares.js";
import { scanSecrets } from "./secret-scan.js";
import { buildSnapshotContent, clipText, createPathScrubber } from "./shared-draft-service.js";

const LIMITS = SHARED_ITEM_FIELD_LIMITS;
const VALID_CARD_KINDS = new Set<string>(ROOM_SHARE_CARD_KINDS);
const VALID_EXCERPT_ROLES = new Set<string>(ROOM_SHARE_CARD_EXCERPT_ROLES);
const CLIENT_ID_MAX = 120;

export interface RoomShareRemote {
  getRoom(roomId: string): Promise<RoomDto>;
  publishRoomShareCard(roomId: string, input: PublishRoomShareCardRequest): Promise<PublishRoomShareCardResponse>;
}

export interface RoomShareDependencies {
  sessions: { getById(sessionId: string): SessionRecord | null };
  /** 会话所属远程项目（需求会话、外部看板会话、项目会话）；未关联远程项目为 null。 */
  remoteProjectOf(sessionId: string): string | null;
  /** 会话工作目录（用于把路径换成相对路径）。 */
  sessionRoot(sessionId: string): string | null;
  /** 与会话快照共用的回合投影（序号从 1 开始）。 */
  rounds(sessionId: string): ProjectedRound[];
  remote: RoomShareRemote;
  /** 用户目录（换成 `~`）；测试可替换。 */
  home?: string;
}

/**
 * 会话内容手动分享到讨论（讨论与会话互通 S3b，技术设计 7.1 / 7.3）：
 * - 预览：按 rounds / message / excerpt 生成卡片草稿，复用会话快照的回合投影与路径替换，扫疑似密钥（只提示不拦截），
 *   超出大小上限时在预览阶段即报错；
 * - 发布：校验会话与目标讨论同属一个远程项目，对标题与内容再做一次幂等的路径替换，直接转发预览过的这一份到云端
 *   （不做版本比对或 409，ADR-0004）。
 */
export class RoomShareService {
  constructor(private readonly deps: RoomShareDependencies) {}

  preview(sessionId: string, raw: unknown): RoomSharePreviewDto {
    const { session } = this.requireShareableSession(sessionId);
    const input = parsePreviewRequest(raw);
    const scrub = this.scrubber(sessionId);
    const t = messagesFor(session.locale).roomShare;
    const rawLabel = session.title.trim();
    const sessionLabel = clipText(scrub(rawLabel === "" ? t.defaultSessionLabel : rawLabel), ROOM_SHARE_CARD_SESSION_LABEL_MAX);

    let cardKind: RoomShareCardKind;
    let content: RoomShareCardContent;
    let roundFrom: number;
    let roundTo: number;
    let rawTitle: string;

    if (input.kind === "rounds") {
      const wanted = new Set(input.rounds);
      const selected = this.deps.rounds(sessionId).filter((round) => wanted.has(round.index));
      if (selected.length === 0) {
        throw new ApiError(400, "VALIDATION_ERROR", (m) => m.roomShare.errors.roundsEmpty);
      }
      const kept = selected.slice(0, LIMITS.rounds);
      cardKind = "rounds";
      content = buildSnapshotContent(kept, scrub, { withProcess: input.withProcess });
      roundFrom = kept[0]!.index;
      roundTo = kept.at(-1)!.index;
      const indexes = kept.map((round) => round.index);
      rawTitle =
        kept.length === 1
          ? t.title.singleRound(sessionLabel, roundFrom)
          : kept.length === roundTo - roundFrom + 1 || kept.length > 5
            ? t.title.roundRange(sessionLabel, roundFrom, roundTo)
            : t.title.roundList(sessionLabel, indexes);
    } else if (input.kind === "message") {
      const found = this.deps.rounds(sessionId).find((round) => round.index === input.roundIndex);
      if (found === undefined) {
        throw new ApiError(400, "VALIDATION_ERROR", (m) => m.roomShare.errors.roundNotFound);
      }
      cardKind = "rounds";
      content = buildSnapshotContent([found], scrub, { withProcess: input.withProcess });
      roundFrom = found.index;
      roundTo = found.index;
      rawTitle = t.title.singleRound(sessionLabel, found.index);
    } else {
      cardKind = "excerpt";
      content = {
        text: clipText(scrub(input.text), LIMITS.text),
        roundIndex: input.roundIndex,
        role: input.role,
      };
      roundFrom = input.roundIndex;
      roundTo = input.roundIndex;
      rawTitle = input.role === "user" ? t.title.excerptQuestion(sessionLabel) : t.title.excerptAnswer(sessionLabel);
    }

    const title = clipText(rawTitle, SHARED_ITEM_TITLE_MAX);
    const sizeBytes = Buffer.byteLength(JSON.stringify(content), "utf8");
    const limitBytes = SHARED_ITEM_MAX_BYTES.snapshot;
    if (sizeBytes > limitBytes) {
      throw new ApiError(400, "VALIDATION_ERROR", (m) =>
        m.roomShare.errors.tooLarge(Math.ceil(sizeBytes / 1024), Math.floor(limitBytes / 1024)),
      );
    }
    const secretHits = [...scanSecrets({ title }), ...scanSecrets(content)];
    const card: RoomShareCardDraft = {
      kind: cardKind,
      title,
      content,
      sessionLabel,
      agentKind: session.agentId,
      roundFrom,
      roundTo,
    };
    return { card, sizeBytes, limitBytes, secretHits };
  }

  async publish(sessionId: string, raw: unknown): Promise<PublishRoomShareCardResponse> {
    const { remoteProjectId } = this.requireShareableSession(sessionId);
    const input = parsePublishRequest(raw);
    const room = await this.deps.remote.getRoom(input.roomId);
    if (room.projectId !== remoteProjectId) {
      throw new ApiError(400, "VALIDATION_ERROR", (m) => m.roomShare.errors.projectMismatch);
    }

    // 发之前再换一次路径并规整（幂等），确保用户预览后微调的标题或内容也不带出本机路径；不做版本比对。
    const scrub = this.scrubber(sessionId);
    const card = scrubCardDraft(input.card, scrub);
    const sizeBytes = Buffer.byteLength(JSON.stringify(card.content), "utf8");
    const limitBytes = SHARED_ITEM_MAX_BYTES.snapshot;
    if (sizeBytes > limitBytes) {
      throw new ApiError(400, "VALIDATION_ERROR", (m) =>
        m.roomShare.errors.tooLarge(Math.ceil(sizeBytes / 1024), Math.floor(limitBytes / 1024)),
      );
    }

    const remoteRequest: PublishRoomShareCardRequest = {
      clientId: input.clientId,
      body: input.body,
      ...(input.mentions === undefined ? {} : { mentions: input.mentions }),
      ...(input.threadRootId === undefined ? {} : { threadRootId: input.threadRootId }),
      card,
    };
    return this.deps.remote.publishRoomShareCard(input.roomId, remoteRequest);
  }

  /** 只限关联了远程项目的主会话（需求会话、外部看板会话、项目会话，kind=normal 且 relation 为空或 continue）。 */
  private requireShareableSession(sessionId: string): { session: SessionRecord; remoteProjectId: string } {
    const session = this.deps.sessions.getById(sessionId);
    if (session === null) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    if (!isMainSession(session)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.notMainSession);
    }
    const remoteProjectId = this.deps.remoteProjectOf(sessionId);
    if (remoteProjectId === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.noRemoteProject);
    }
    return { session, remoteProjectId };
  }

  private scrubber(sessionId: string): (text: string) => string {
    return createPathScrubber(this.deps.sessionRoot(sessionId), this.deps.home);
  }
}

function parsePreviewRequest(raw: unknown): RoomSharePreviewRequest {
  const body = requireObject(raw, () => new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject));
  const kind = body["kind"];
  if (kind === "rounds") {
    const rawRounds = body["rounds"];
    if (!Array.isArray(rawRounds)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.roundsEmpty);
    }
    const rounds = rawRounds.filter((value): value is number => Number.isSafeInteger(value) && value >= 1);
    if (rounds.length === 0) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.roundsEmpty);
    }
    const withProcess = parseWithProcess(body["withProcess"]);
    return { kind: "rounds", rounds, withProcess };
  }
  if (kind === "message") {
    const roundIndex = parsePositiveInt(body["roundIndex"]);
    if (roundIndex === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.roundIndexInvalid);
    }
    const withProcess = parseWithProcess(body["withProcess"]);
    return { kind: "message", roundIndex, withProcess };
  }
  if (kind === "excerpt") {
    const roundIndex = parsePositiveInt(body["roundIndex"]);
    if (roundIndex === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.roundIndexInvalid);
    }
    const role = body["role"];
    if (typeof role !== "string" || !VALID_EXCERPT_ROLES.has(role)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.excerptRoleInvalid);
    }
    const text = body["text"];
    if (typeof text !== "string" || text.trim() === "") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.excerptEmpty);
    }
    return { kind: "excerpt", roundIndex, role: role as RoomShareCardExcerptRole, text };
  }
  throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.kindInvalid);
}

function parsePublishRequest(raw: unknown): PublishRoomShareRequest {
  const value = requireObject(raw, () => new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject));
  const roomId = typeof value["roomId"] === "string" ? value["roomId"].trim() : "";
  if (roomId === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.roomIdRequired);
  }
  const clientId = typeof value["clientId"] === "string" ? value["clientId"].trim() : "";
  if (clientId === "" || Array.from(clientId).length > CLIENT_ID_MAX) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.clientIdRequired);
  }
  const body = value["body"];
  if (typeof body !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.bodyInvalid);
  }
  const rawMentions = value["mentions"];
  let mentions: RoomMentionInput[] | undefined;
  if (rawMentions !== undefined) {
    if (!Array.isArray(rawMentions)) {
      throw new ApiError(400, "VALIDATION_ERROR", "mentions must be an array");
    }
    mentions = rawMentions as RoomMentionInput[];
  }
  const rawThreadRootId = value["threadRootId"];
  let threadRootId: string | null | undefined;
  if (rawThreadRootId === undefined) {
    threadRootId = undefined;
  } else if (rawThreadRootId === null) {
    threadRootId = null;
  } else if (typeof rawThreadRootId === "string") {
    const trimmed = rawThreadRootId.trim();
    threadRootId = trimmed === "" ? null : trimmed;
  } else {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.threadRootIdInvalid);
  }
  const card = parseCardDraft(value["card"]);
  return {
    roomId,
    clientId,
    body,
    ...(mentions === undefined ? {} : { mentions }),
    ...(threadRootId === undefined ? {} : { threadRootId }),
    card,
  };
}

function parseCardDraft(raw: unknown): RoomShareCardDraft {
  const card = requireObject(raw, () => invalidCard("card"));
  const kind = card["kind"];
  if (typeof kind !== "string" || !VALID_CARD_KINDS.has(kind)) {
    throw invalidCard("kind");
  }
  const title = card["title"];
  if (typeof title !== "string" || title.trim() === "") {
    throw invalidCard("title");
  }
  const sessionLabel = card["sessionLabel"];
  if (typeof sessionLabel !== "string" || sessionLabel.trim() === "") {
    throw invalidCard("sessionLabel");
  }
  const agentKind = card["agentKind"];
  if (typeof agentKind !== "string" || agentKind.trim() === "") {
    throw invalidCard("agentKind");
  }
  const roundFrom = parsePositiveInt(card["roundFrom"]);
  if (roundFrom === null) {
    throw invalidCard("roundFrom");
  }
  const roundTo = parsePositiveInt(card["roundTo"]);
  if (roundTo === null || roundTo < roundFrom) {
    throw invalidCard("roundTo");
  }
  const content = parseCardContent(kind as RoomShareCardKind, card["content"]);
  return {
    kind: kind as RoomShareCardKind,
    title: title.trim(),
    content,
    sessionLabel: sessionLabel.trim(),
    agentKind: agentKind.trim(),
    roundFrom,
    roundTo,
  };
}

function parseCardContent(kind: RoomShareCardKind, raw: unknown): RoomShareCardContent {
  const value = requireObject(raw, () => invalidCard("content"));
  if (kind === "excerpt") {
    const text = value["text"];
    if (typeof text !== "string") throw invalidCard("content.text");
    const roundIndex = parsePositiveInt(value["roundIndex"]);
    if (roundIndex === null) throw invalidCard("content.roundIndex");
    const role = value["role"];
    if (typeof role !== "string" || !VALID_EXCERPT_ROLES.has(role)) throw invalidCard("content.role");
    return { text, roundIndex, role: role as RoomShareCardExcerptRole };
  }
  const rawRounds = value["rounds"];
  if (!Array.isArray(rawRounds)) throw invalidCard("content.rounds");
  const rounds = rawRounds.slice(0, LIMITS.rounds).map((entry, index) => {
    const field = `content.rounds[${String(index)}]`;
    const round = requireObject(entry, () => invalidCard(field));
    const userText = round["userText"];
    if (typeof userText !== "string") throw invalidCard(`${field}.userText`);
    const answer = round["answer"];
    if (answer !== undefined && answer !== null && typeof answer !== "string") throw invalidCard(`${field}.answer`);
    const rawFiles = round["files"];
    let files: string[];
    if (rawFiles === undefined || rawFiles === null) {
      files = [];
    } else if (Array.isArray(rawFiles) && rawFiles.every((item) => typeof item === "string")) {
      files = (rawFiles as string[]).slice(0, LIMITS.list);
    } else {
      throw invalidCard(`${field}.files`);
    }
    const rawCommands = round["commands"];
    let commands: Array<{ command: string; exitCode: number | null }>;
    if (rawCommands === undefined || rawCommands === null) {
      commands = [];
    } else if (Array.isArray(rawCommands)) {
      commands = rawCommands.slice(0, LIMITS.list).map((item, commandIndex) => {
        const commandField = `${field}.commands[${String(commandIndex)}]`;
        const cmd = requireObject(item, () => invalidCard(commandField));
        if (typeof cmd["command"] !== "string") throw invalidCard(`${commandField}.command`);
        const exitCode = cmd["exitCode"];
        return {
          command: cmd["command"],
          exitCode: Number.isSafeInteger(exitCode) ? (exitCode as number) : null,
        };
      });
    } else {
      throw invalidCard(`${field}.commands`);
    }
    const startedAt = round["startedAt"];
    return {
      userText,
      answer: typeof answer === "string" ? answer : null,
      files,
      commands,
      startedAt: typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : null,
    };
  });
  return { rounds };
}

function scrubCardDraft(card: RoomShareCardDraft, scrub: (text: string) => string): RoomShareCardDraft {
  const title = clipText(scrub(card.title).trim(), SHARED_ITEM_TITLE_MAX);
  if (title === "") throw invalidCard("title");
  const sessionLabel = clipText(scrub(card.sessionLabel).trim(), ROOM_SHARE_CARD_SESSION_LABEL_MAX);
  if (sessionLabel === "") throw invalidCard("sessionLabel");

  if (card.kind === "excerpt") {
    const excerpt = card.content as RoomShareCardExcerptContent;
    const content: RoomShareCardExcerptContent = {
      text: clipText(scrub(excerpt.text), LIMITS.text),
      roundIndex: excerpt.roundIndex,
      role: excerpt.role,
    };
    return { ...card, title, sessionLabel, content };
  }
  const roundsContent = card.content as RoomShareCardRoundsContent;
  const content: RoomShareCardRoundsContent = {
    rounds: roundsContent.rounds.slice(0, LIMITS.rounds).map((round) => ({
      userText: clipText(scrub(round.userText), LIMITS.text),
      answer: round.answer === null ? null : clipText(scrub(round.answer), LIMITS.text),
      files: round.files.slice(0, LIMITS.list).map((file) => clipText(scrub(file), LIMITS.item)),
      commands: round.commands.slice(0, LIMITS.list).map((command) => ({
        command: clipText(scrub(command.command), LIMITS.item),
        exitCode: command.exitCode,
      })),
      startedAt: round.startedAt,
    })),
  };
  return { ...card, title, sessionLabel, content };
}

function parseWithProcess(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.withProcessInvalid);
  }
  return value;
}

function parsePositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function requireObject(value: unknown, onError: () => ApiError): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw onError();
  }
  return value as Record<string, unknown>;
}

function invalidCard(field: string): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", (t) => t.roomShare.errors.cardInvalid(field));
}
