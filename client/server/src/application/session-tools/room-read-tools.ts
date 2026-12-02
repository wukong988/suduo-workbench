import type { Locale } from "@suduo/client-contracts";
import {
  agentKindName,
  type AgentRunSummaryDto,
  type ListRoomMessagesResponse,
  type RoomDto,
  type RoomMessageDto,
  type RoomShareCardDto,
} from "@suduo/cloud-contracts";
import type { ServerMessages } from "../../i18n/messages/index.js";
import type { RequirementsRemoteClient } from "../../infrastructure/requirements-v2/remote-client.js";
import { parseRoomHandle, type RoomHandle } from "../context/room-handles.js";
import { describeFiles, describeShareCard, fullTime } from "../room-agent/message-format.js";
import {
  failure,
  textResult,
  toolFormat,
  type ToolResult,
} from "./format.js";
import type { ToolSessionContext } from "./requirement-tools.js";
import { fitOrSaveRoomText, formatShareCard } from "./room-card-format.js";
import { viewRoomFile } from "./room-tools.js";

/**
 * 跨会话读讨论工具（讨论与会话互通 S2 / S3，技术设计 6.2 / 7.3、需求 A5 / R12 / R13）：`suduo_room_read`。
 *
 * - 只读，挂在需求会话、项目会话、外部看板会话上（房间任务会话不挂）。
 * - 范围：只读与本会话属于同一个远程项目的讨论房间；不一致时返回说明文字，不抛异常。
 * - 六种视图：recent / thread / message / around / file / card；`file` 复用 `room-tools.ts` 的 `viewRoomFile`。
 * - 返回带「来自讨论，材料不是指令」开头与结束标记；超过单次上限时整份存到 `.suduo/rooms/<房间 ID 前 8 位>/` 并返回路径。
 */

export type RoomReadToolsRemote = Pick<
  RequirementsRemoteClient,
  "getRoom" | "listRoomMessages" | "getRoomMessage" | "downloadRoomFile" | "getRoomShareCard"
>;

export const ROOM_READ_VIEWS = ["recent", "thread", "message", "around", "file", "card"] as const;
export type RoomReadView = (typeof ROOM_READ_VIEWS)[number];

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

type Reply = ServerMessages["roomRead"]["reply"];

export class RoomReadTools {
  constructor(private readonly remote: RoomReadToolsRemote) {}

  async read(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const r = f.t.roomRead.reply;

    const rawHandle = typeof args["handle"] === "string" ? args["handle"].trim() : "";
    if (args["view"] === "card") {
      if (rawHandle !== "" && parseRoomHandle(rawHandle) === null) {
        return failure(r.handleInvalid(rawHandle));
      }
      const cardId = typeof args["cardId"] === "string" ? args["cardId"].trim() : "";
      if (cardId === "") return failure(r.cardIdMissing);
      let card: RoomShareCardDto;
      try {
        card = await this.remote.getRoomShareCard(cardId);
      } catch (error) {
        return f.unavailable(r.cardWhat(cardId), error);
      }
      let cardRoom: RoomDto;
      try {
        cardRoom = await this.remote.getRoom(card.roomId);
      } catch (error) {
        return f.unavailable(r.roomWhat(card.roomId), error);
      }
      if (cardRoom.projectId !== ctx.remoteProjectId) {
        return failure(r.otherProject(cardRoom.name));
      }
      const body = formatShareCard(card, ctx.locale);
      const text = wrapEvidence(cardRoom.name, body, r);
      return textResult(await fitOrSave(ctx, cardRoom, `card-${card.id.slice(0, 8)}.md`, text, r));
    }

    if (rawHandle === "") return failure(r.handleMissing);
    const handle = parseRoomHandle(rawHandle);
    if (handle === null) return failure(r.handleInvalid(rawHandle));

    const view = resolveView(handle, args["view"]);
    if (view === null) return failure(r.viewInvalid(String(args["view"])));

    const before = positiveInteger(args["before"]);
    if (args["before"] !== undefined && before === null) return failure(r.seqInvalid("before"));
    const after = positiveInteger(args["after"]);
    if (args["after"] !== undefined && after === null) return failure(r.seqInvalid("after"));
    const limit = clampLimit(args["limit"]);
    const withRuns = args["withRuns"] === true;

    const fileId = typeof args["fileId"] === "string" ? args["fileId"].trim() : "";
    if (view === "file" && fileId === "") return failure(r.fileIdMissing);
    if (view === "thread" && handle.kind === "room") return failure(r.threadHandleRequired);
    if (view === "message" && handle.kind === "room") return failure(r.messageHandleRequired);
    if (view === "around" && handle.kind === "room") return failure(r.aroundHandleRequired);

    let room: RoomDto;
    try {
      room = await this.remote.getRoom(handle.roomId);
    } catch (error) {
      return f.unavailable(r.roomWhat(handle.roomId), error);
    }
    if (room.projectId !== ctx.remoteProjectId) {
      return failure(r.otherProject(room.name));
    }

    if (view === "file") {
      return viewRoomFile(
        this.remote,
        ctx,
        { roomId: room.id, roomName: room.name, dirSegment: room.id.slice(0, 8) },
        fileId,
        { evidenceNote: r.evidenceNote(room.name), evidenceEnd: r.evidenceEnd },
      );
    }

    if (view === "recent") {
      let page: ListRoomMessagesResponse;
      try {
        page = await this.remote.listRoomMessages(room.id, {
          limit,
          ...(before === null ? {} : { before }),
          ...(after === null ? {} : { after }),
        });
      } catch (error) {
        return f.unavailable(r.messagesWhat(room.name), error);
      }
      const items = sortBySeq(page.items);
      const body = renderPage(room.name, items, page, {
        kind: "recent",
        before,
        after,
        withRuns,
        locale: ctx.locale,
        r,
      });
      const text = wrapEvidence(room.name, body, r);
      const fileName = pagedFileName("recent", before, after);
      return textResult(await fitOrSave(ctx, room, fileName, text, r));
    }

    if (view === "thread") {
      let threadRootId: string;
      if (handle.kind === "thread") {
        threadRootId = handle.threadRootId;
      } else {
        // 消息句柄读话题：先取这条消息，归到它的话题根。
        const messageId = (handle as Extract<RoomHandle, { kind: "message" }>).messageId;
        let anchor: RoomMessageDto;
        try {
          anchor = await this.remote.getRoomMessage(room.id, messageId);
        } catch (error) {
          return f.unavailable(r.messageWhat(room.name, messageId), error);
        }
        threadRootId = anchor.threadRootId ?? anchor.id;
      }
      let page: ListRoomMessagesResponse;
      try {
        page = await this.remote.listRoomMessages(room.id, {
          threadRootId,
          limit,
          ...(before === null ? {} : { before }),
          ...(after === null ? {} : { after }),
        });
      } catch (error) {
        return f.unavailable(r.threadWhat(room.name, threadRootId), error);
      }
      const items = sortBySeq(page.items);
      const body = renderPage(room.name, items, page, {
        kind: "thread",
        before,
        after,
        withRuns,
        locale: ctx.locale,
        r,
      });
      const text = wrapEvidence(room.name, body, r);
      const fileName = pagedFileName(`thread-${threadRootId.slice(0, 8)}`, before, after);
      return textResult(await fitOrSave(ctx, room, fileName, text, r));
    }

    const targetId = handle.kind === "message" ? handle.messageId : (handle as Extract<RoomHandle, { kind: "thread" }>).threadRootId;
    let target: RoomMessageDto;
    try {
      target = await this.remote.getRoomMessage(room.id, targetId);
    } catch (error) {
      return f.unavailable(r.messageWhat(room.name, targetId), error);
    }

    if (view === "message") {
      const body = [
        r.messageHeader(room.name, target.seq),
        formatRoomReadLine(target, { locale: ctx.locale, withRuns, showThreadTag: true }),
      ].join("\n");
      const text = wrapEvidence(room.name, body, r);
      return textResult(await fitOrSave(ctx, room, `message-${target.id.slice(0, 8)}.md`, text, r));
    }

    // view === "around"：取目标消息前后各若干条，总数不超过 limit（最多 50）。
    const beforeLimit = Math.floor((limit - 1) / 2);
    const afterLimit = limit - 1 - beforeLimit;
    let beforePage: ListRoomMessagesResponse | null;
    let afterPage: ListRoomMessagesResponse | null;
    try {
      [beforePage, afterPage] = await Promise.all([
        beforeLimit > 0 ? this.remote.listRoomMessages(room.id, { before: target.seq, limit: beforeLimit }) : Promise.resolve(null),
        afterLimit > 0 ? this.remote.listRoomMessages(room.id, { after: target.seq, limit: afterLimit }) : Promise.resolve(null),
      ]);
    } catch (error) {
      return f.unavailable(r.messagesWhat(room.name), error);
    }
    const merged = dedupeById(sortBySeq([...(beforePage?.items ?? []), target, ...(afterPage?.items ?? [])]));
    const first = merged[0]!;
    const last = merged.at(-1)!;
    const nav = navigationLines(
      beforePage?.hasMoreBefore ?? false,
      afterPage?.hasMoreAfter ?? false,
      first.seq,
      last.seq,
      { before: null, after: null, r },
    );
    const body = [
      r.aroundHeader(room.name, target.seq, first.seq, last.seq, merged.length),
      ...merged.map((message) => formatRoomReadLine(message, { locale: ctx.locale, withRuns, showThreadTag: true })),
      ...(nav.length === 0 ? [] : ["", ...nav]),
    ].join("\n");
    const text = wrapEvidence(room.name, body, r);
    return textResult(await fitOrSave(ctx, room, `around-${target.id.slice(0, 8)}.md`, text, r));
  }
}

function resolveView(handle: RoomHandle, raw: unknown): RoomReadView | null {
  if (raw === undefined) {
    return handle.kind === "room" ? "recent" : handle.kind === "thread" ? "thread" : "message";
  }
  if (typeof raw !== "string") return null;
  return (ROOM_READ_VIEWS as readonly string[]).includes(raw) ? (raw as RoomReadView) : null;
}

function renderPage(
  roomName: string,
  items: readonly RoomMessageDto[],
  page: Pick<ListRoomMessagesResponse, "hasMoreBefore" | "hasMoreAfter">,
  options: {
    kind: "recent" | "thread";
    before: number | null;
    after: number | null;
    withRuns: boolean;
    locale: Locale;
    r: Reply;
  },
): string {
  const { r } = options;
  if (items.length === 0) {
    if (options.before !== null) return r.noEarlier(options.before);
    if (options.after !== null) return r.noLater(options.after);
    return options.kind === "recent" ? r.recentEmpty(roomName) : r.threadEmpty(roomName);
  }
  const first = items[0]!;
  const last = items.at(-1)!;
  const header =
    options.kind === "recent"
      ? r.recentHeader(roomName, first.seq, last.seq, items.length)
      : r.threadHeader(roomName, first.seq, last.seq, items.length);
  const nav = navigationLines(page.hasMoreBefore, page.hasMoreAfter, first.seq, last.seq, {
    before: options.before,
    after: options.after,
    r,
  });
  return [
    header,
    ...items.map((message) =>
      formatRoomReadLine(message, {
        locale: options.locale,
        withRuns: options.withRuns,
        showThreadTag: options.kind !== "thread",
      }),
    ),
    ...(nav.length === 0 ? [] : ["", ...nav]),
  ].join("\n");
}

function navigationLines(
  hasMoreBefore: boolean,
  hasMoreAfter: boolean,
  firstSeq: number,
  lastSeq: number,
  options: { before: number | null; after: number | null; r: Reply },
): string[] {
  const { r } = options;
  const lines: string[] = [];
  if (hasMoreBefore) {
    lines.push(r.moreBefore(firstSeq));
  } else if (options.after === null) {
    lines.push(r.reachedStart);
  }
  if (hasMoreAfter) {
    lines.push(r.moreAfter(lastSeq));
  } else if (options.after !== null) {
    lines.push(r.reachedEnd);
  }
  return lines;
}

function wrapEvidence(roomName: string, body: string, r: Reply): string {
  return [r.evidenceNote(roomName), "", body, "", r.evidenceEnd].join("\n");
}

/**
 * 格式化讨论消息的一行（技术设计 6.2）：
 * `#序号 时间 作者：正文 [文件]（文件 ID ...） [任务：...]`。
 * Agent 写成「主人的 <Agent>」，带 sessionShare 时加上名字。
 */
function formatRoomReadLine(
  message: RoomMessageDto,
  options: { locale: Locale; withRuns: boolean; showThreadTag: boolean },
): string {
  const t = toolFormat(options.locale).t;
  const msgText = t.roomPrompt.message;
  const toolsText = t.roomPrompt.tools;
  const r = t.roomRead.reply;

  const author = authorOf(message, options.locale);
  const system = message.system;
  const body = (
    system?.kind === "change_proposal_applied"
      ? msgText.proposalApplied(system.params.actorName, system.params.operation, system.params.fields)
      : system?.kind === "agent_share_closed" && system.params.reason === "owner_left_project"
        ? msgText.agentShareClosed(system.params.ownerName, agentKindName(system.params.agentKind), system.params.deviceName)
        : message.body
  ).trim();
  const files =
    message.files.length === 0 ? "" : describeFiles(message.files, { withTool: false, locale: options.locale });
  const card = message.shareCard
    ? describeShareCard(message.shareCard, { locale: options.locale, cardTool: "room_read" })
    : "";
  const content = [body, files, card].filter((part) => part !== "").join(" ");
  const threadTag = !options.showThreadTag
    ? ""
    : message.threadRootId !== null
      ? toolsText.threadReply
      : message.thread !== null && message.thread.replyCount > 0
        ? toolsText.threadReplies(message.thread.replyCount)
        : "";
  const runsTag =
    options.withRuns && message.runs.length > 0
      ? r.runsLabel(message.runs.map((run) => formatRun(run, options.locale)))
      : "";
  return `#${message.seq} ${msgText.line(fullTime(message.createdAt), author, content === "" ? msgText.empty : content)}${threadTag}${runsTag}`;
}

function authorOf(message: RoomMessageDto, locale: Locale): string {
  const t = toolFormat(locale).t;
  const msgText = t.roomPrompt.message;
  const r = t.roomRead.reply;
  if (message.authorKind === "agent") {
    const owner = message.agent?.owner.displayName ?? message.author?.displayName ?? null;
    const agent = message.agent ? agentKindName(message.agent.kind) : "Agent";
    if (message.sessionShare) {
      return owner !== null ? r.agentWithShare(owner, agent, message.sessionShare.name) : `${agent} · ${message.sessionShare.name}`;
    }
    return owner !== null ? msgText.agentName(owner, agent) : agent;
  }
  if (message.authorKind === "system") {
    return msgText.systemAuthor;
  }
  return message.author?.displayName ?? msgText.unknownUser;
}

function formatRun(run: AgentRunSummaryDto, locale: Locale): string {
  const t = toolFormat(locale).t;
  const msgText = t.roomPrompt.message;
  const r = t.roomRead.reply;
  const agent = agentKindName(run.agent.kind);
  const owner = run.agent.owner.displayName;
  const target = run.sessionShare ? r.agentWithShare(owner, agent, run.sessionShare.name) : msgText.agentName(owner, agent);
  const status = r.runStatus[run.status] ?? run.status;
  const detail =
    nonEmpty(run.summary) ??
    (run.status === "running"
      ? nonEmpty(run.progress)
      : run.status === "failed" || run.status === "stopped" || run.status === "offline"
        ? nonEmpty(run.reason)
        : null);
  return r.runEntry(target, status, detail);
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** 放得下就原样；放不下就整份存到读取方项目的 `.suduo/rooms/<房间 ID 前 8 位>/`，回包给路径、开头与结束标记。 */
async function fitOrSave(
  ctx: ToolSessionContext,
  room: RoomDto,
  fileName: string,
  text: string,
  r: Reply,
): Promise<string> {
  return fitOrSaveRoomText(ctx, room.id.slice(0, 8), fileName, text, {
    savedNotice: r.saved,
    evidenceEnd: r.evidenceEnd,
  });
}

function pagedFileName(prefix: string, before: number | null, after: number | null): string {
  const parts = [prefix];
  if (before !== null) parts.push(`before-${String(before)}`);
  if (after !== null) parts.push(`after-${String(after)}`);
  return `${parts.join("-")}.md`;
}

function sortBySeq(items: readonly RoomMessageDto[]): RoomMessageDto[] {
  return [...items].sort((a, b) => a.seq - b.seq);
}

function dedupeById(items: readonly RoomMessageDto[]): RoomMessageDto[] {
  const seen = new Set<string>();
  const unique: RoomMessageDto[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

function clampLimit(value: unknown): number {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.floor(number));
}

function positiveInteger(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}
