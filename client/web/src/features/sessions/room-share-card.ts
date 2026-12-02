import type { RoomShareCardDraft, SessionRoundSummaryDto } from "@suduo/client-contracts";
import {
  agentKindName,
  type RoomMessageDto,
  type RoomShareCardExcerptRole,
  type RoomShareCardSummaryDto,
} from "@suduo/cloud-contracts";
import type { TimelineEntry } from "../../event-projection/timeline.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";

/**
 * 会话内容分享到讨论（讨论与会话互通 S3）的共用纯逻辑：
 * 回合序号映射（优先 turnId，退回时间线先后）、选中引用格式、时间线选区归属判定、
 * 卡片来源文案、讨论最近顶层消息筛选与跳转路由拼接。
 */

/** 打开分享对话框的三种入口载荷。 */
export type ShareToRoomTarget =
  | { kind: "rounds"; rounds: number[] }
  | { kind: "message"; roundIndex: number }
  | { kind: "excerpt"; roundIndex: number; role: RoomShareCardExcerptRole; text: string };

/** 时间线各条目对应的回合序号（从 1 开始）。 */
export interface TimelineRoundIndex {
  byTurnEntryId: ReadonlyMap<string, number>;
  byTurnId: ReadonlyMap<string, number>;
  byUserMessageId: ReadonlyMap<string, number>;
}

/**
 * 把时间线上的回合与用户消息对上服务端回合序号（从 1 开始）：
 * 1. 先按 `listSessionRounds` 返回的 `turnId → index` 匹配；
 * 2. 对不上时（老本机服务没有 turnId、还没取回或事件缺 turnId），退回按时间线上回合出现的先后（1, 2, 3…）算。
 */
export function buildTimelineRoundIndex(
  timeline: readonly TimelineEntry[],
  rounds?: readonly SessionRoundSummaryDto[] | null,
): TimelineRoundIndex {
  const serverByTurnId = new Map<string, number>();
  if (rounds != null) {
    for (const round of rounds) {
      if (typeof round.turnId === "string" && round.turnId !== "") {
        serverByTurnId.set(round.turnId, round.index);
      }
    }
  }

  const byTurnEntryId = new Map<string, number>();
  const byTurnId = new Map<string, number>();
  const byUserMessageId = new Map<string, number>();

  let turnOrdinal = 0;
  let maxRound = 0;
  const turnRoundByTimelineIndex = new Map<number, number>();

  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i]!;
    if (entry.kind !== "turn") continue;
    turnOrdinal += 1;
    const matched = entry.turn.turnId !== null ? serverByTurnId.get(entry.turn.turnId) : undefined;
    const roundIndex = matched ?? turnOrdinal;
    byTurnEntryId.set(entry.turn.id, roundIndex);
    turnRoundByTimelineIndex.set(i, roundIndex);
    if (entry.turn.turnId !== null) {
      byTurnId.set(entry.turn.turnId, roundIndex);
    }
    if (roundIndex > maxRound) maxRound = roundIndex;

    // 回合内插进来的用户消息归属当前回合。
    for (const block of entry.turn.blocks) {
      if (block.kind !== "user") continue;
      const inlineMatched =
        block.message.turnId !== null ? (serverByTurnId.get(block.message.turnId) ?? byTurnId.get(block.message.turnId)) : undefined;
      byUserMessageId.set(block.message.id, inlineMatched ?? roundIndex);
    }
  }

  // 顶层用户消息：先按 message.turnId 对，对不上就归给它后面紧接着的那个回合，后面还没有回合则按下一轮算。
  let seenTurnRound = 0;
  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i]!;
    if (entry.kind === "turn") {
      seenTurnRound = turnRoundByTimelineIndex.get(i) ?? seenTurnRound;
      continue;
    }
    if (entry.kind !== "user") continue;
    const turnId = entry.message.turnId;
    const matched = turnId !== null ? (byTurnId.get(turnId) ?? serverByTurnId.get(turnId)) : undefined;
    if (matched !== undefined) {
      byUserMessageId.set(entry.message.id, matched);
      continue;
    }
    let nextTurnRound: number | null = null;
    for (let j = i + 1; j < timeline.length; j += 1) {
      const candidate = turnRoundByTimelineIndex.get(j);
      if (candidate !== undefined) {
        nextTurnRound = candidate;
        break;
      }
    }
    byUserMessageId.set(entry.message.id, nextTurnRound ?? Math.max(seenTurnRound, maxRound) + 1);
  }

  return { byTurnEntryId, byTurnId, byUserMessageId };
}

/** 格式化「引用到输入框」的引用块：每行加 `> `，最后一行写「> —— 第 N 轮」。 */
export function formatSessionQuote(
  selectedText: string,
  roundIndex: number,
  t: Messages = messagesFor(currentLocale()),
): string {
  const quoted = selectedText
    .replace(/\r\n?/gu, "\n")
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const attribution = t.sessions.roomShareCard.selection.quoteAttribution(roundIndex);
  return `${quoted}\n${attribution}\n\n`;
}

export type SessionSelectionHit =
  | { kind: "single"; selectableId: string; role: RoomShareCardExcerptRole; roundIndex: number }
  | { kind: "multiple" };

/**
 * 判定会话时间线里的选区落点：
 * - 落在同一条用户消息或同一个 Agent 回合内：返回 single（带 role 与 roundIndex）；
 * - 跨了多条消息（含从回合跨到内嵌用户消息）：返回 multiple（提示「只能在一条消息里选」）；
 * - 落在可选消息之外（如系统提示、委派卡片）：返回 null。
 */
export function resolveSessionMessageSelection(range: Range, container: HTMLElement): SessionSelectionHit | null {
  const closestSelectable = (node: Node): HTMLElement | null => {
    const element = node instanceof Element ? node : node.parentElement;
    const found = element?.closest<HTMLElement>("[data-session-selectable]") ?? null;
    return found !== null && container.contains(found) ? found : null;
  };

  const toSingle = (element: HTMLElement): SessionSelectionHit | null => {
    const selectableId = element.getAttribute("data-selectable-id");
    const role = element.getAttribute("data-session-selectable");
    const rawRound = Number(element.getAttribute("data-round-index"));
    if (
      selectableId === null ||
      (role !== "user" && role !== "agent") ||
      !Number.isSafeInteger(rawRound) ||
      rawRound < 1
    ) {
      return null;
    }
    return { kind: "single", selectableId, role, roundIndex: rawRound };
  };

  const startEl = closestSelectable(range.startContainer);
  const endEl = closestSelectable(range.endContainer);

  if (startEl !== null && endEl !== null) {
    if (startEl !== endEl) return { kind: "multiple" };
    // 同一外层回合内若选区跨过了内嵌的用户消息，也算跨多条消息。
    const nested = [...startEl.querySelectorAll<HTMLElement>("[data-session-selectable]")].filter((child) =>
      rangeIntersectsElement(range, child),
    );
    if (nested.length > 0) return { kind: "multiple" };
    return toSingle(startEl);
  }

  if (startEl !== null || endEl !== null) {
    // 一端在消息内、另一端在消息外：看有没有同时扫到别的消息。
    const touched = intersectingSelectables(range, container);
    if (touched.length > 1) return { kind: "multiple" };
    return toSingle(startEl ?? endEl!);
  }

  // 两端都在消息外（如全选容器）：检查与选区相交的消息数。
  const touched = intersectingSelectables(range, container);
  if (touched.length > 1) return { kind: "multiple" };
  if (touched.length === 1) return toSingle(touched[0]!);
  return null;
}

function intersectingSelectables(range: Range, container: HTMLElement): HTMLElement[] {
  const ids = new Set<string>();
  const elements: HTMLElement[] = [];
  for (const candidate of container.querySelectorAll<HTMLElement>("[data-session-selectable]")) {
    if (!rangeIntersectsElement(range, candidate)) continue;
    const id = candidate.getAttribute("data-selectable-id");
    if (id === null || ids.has(id)) continue;
    ids.add(id);
    elements.push(candidate);
  }
  return elements;
}

function rangeIntersectsElement(range: Range, element: HTMLElement): boolean {
  if (typeof range.intersectsNode === "function") return range.intersectsNode(element);
  const nodeRange = element.ownerDocument.createRange();
  nodeRange.selectNodeContents(element);
  return (
    range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0 &&
    range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0
  );
}

/** 讨论卡片的来源行：「<分享人> 分享了 <Agent> 会话「sessionLabel」第 x–y 轮」，excerpt 写「…的一段」。 */
export function formatShareCardSource(
  card: Pick<RoomShareCardSummaryDto, "kind" | "sessionLabel" | "agentKind" | "roundFrom" | "roundTo" | "publishedBy">,
  t: Messages = messagesFor(currentLocale()),
): string {
  const author = card.publishedBy.displayName;
  const agent = agentKindName(card.agentKind);
  const sc = t.rooms.shareCard;
  if (card.kind === "excerpt") {
    return sc.sourceExcerpt(author, agent, card.sessionLabel, card.roundFrom);
  }
  if (card.roundFrom === card.roundTo) {
    return sc.sourceSingleRound(author, agent, card.sessionLabel, card.roundFrom);
  }
  return sc.sourceRoundRange(author, agent, card.sessionLabel, card.roundFrom, card.roundTo);
}

/** 分享对话框预览里的来源行（无分享人前缀）。 */
export function formatSharePreviewSource(
  card: Pick<RoomShareCardDraft, "kind" | "sessionLabel" | "agentKind" | "roundFrom" | "roundTo">,
  t: Messages = messagesFor(currentLocale()),
): string {
  const agent = agentKindName(card.agentKind);
  const sc = t.rooms.shareCard;
  if (card.kind === "excerpt") {
    return sc.previewExcerpt(agent, card.sessionLabel, card.roundFrom);
  }
  if (card.roundFrom === card.roundTo) {
    return sc.previewSingleRound(agent, card.sessionLabel, card.roundFrom);
  }
  return sc.previewRoundRange(agent, card.sessionLabel, card.roundFrom, card.roundTo);
}

/** 从讨论消息页里挑出最近 N 条可回复的顶层消息（新的在前）。 */
export function recentThreadCandidates(messages: readonly RoomMessageDto[], limit = 10): RoomMessageDto[] {
  return messages
    .filter((message) => message.threadRootId === null && message.authorKind !== "system")
    .slice(-limit)
    .reverse();
}

/** 发布成功后的讨论跳转路径：`/p/$projectId/rooms/$roomId?thread=<id>`。 */
export function roomShareMessageHref(remoteProjectId: string, roomId: string, threadId: string): string {
  return `/p/${encodeURIComponent(remoteProjectId)}/rooms/${encodeURIComponent(roomId)}?thread=${encodeURIComponent(threadId)}`;
}
