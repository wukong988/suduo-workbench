import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  isSuDuoOpsToolName,
  SUDUO_TOOL_CONFIRM_METHOD,
  SUDUO_TOOL_NATIVE_METHOD,
  toolCallConfirmationOf,
  type ApprovalKind,
  type AttentionDirectAction,
  type AttentionItemDto,
  type AttentionItemKind,
  type AttentionResponse,
  type DelegationDto,
  type EventEnvelope,
  type JsonValue,
  type Locale,
  type ReviewDto,
} from "@suduo/client-contracts";
import {
  ROOM_SSE_EVENT_NAME,
  type ChangeProposalDto,
  type RoomEventDto,
  type RoomMessageDto,
} from "@suduo/cloud-contracts";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";
import type { ApprovalRecord, ApprovalRepository } from "../../infrastructure/db/repositories/approval-repository.js";
import type { DelegationRecord, DelegationRepository } from "../../infrastructure/db/repositories/delegation-repository.js";
import type { EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { ProjectRepository } from "../../infrastructure/db/repositories/project-repository.js";
import type { ReviewRecord, ReviewRepository } from "../../infrastructure/db/repositories/review-repository.js";
import type {
  SessionApprovalMode,
  SessionRecord,
  SessionRepository,
} from "../../infrastructure/db/repositories/session-repository.js";
import type { EventBroker } from "../event-broker.js";
import type { RemoteEventsHub, RemoteEventsSignal } from "../remote-events-hub.js";
import { reduceSessionRunStatuses } from "../session-run-status-reducer.js";

/** 启动恢复时扫描最近活跃会话的上限。 */
const RECOVERY_SESSION_LIMIT = 200;
/** 待处理评审意见的恢复窗口（14 天，与 MyWorkbenchService 一致）。 */
const PENDING_REVIEW_WINDOW_MS = 14 * 24 * 60 * 60_000;
/** 讨论 @ 我摘要截取上限（需求 7.2：前 60 字）。 */
const ROOM_MENTION_SUMMARY_MAX = 60;
/** 通用摘要单行截断长度。 */
const SUMMARY_MAX = 120;

const KIND_PRIORITY: Record<AttentionItemKind, number> = {
  approval: 0,
  failed_turn: 1,
  delegation_verdict: 2,
  review: 3,
  room_mention: 4,
  change_proposal: 5,
};

export type AttentionChangeEvent =
  | { type: "added"; item: AttentionItemDto }
  | { type: "removed"; id: string; kind: AttentionItemKind; sessionId?: string; roomId?: string };

export type AttentionListener = (event: AttentionChangeEvent) => void;

export interface AttentionServiceDependencies {
  broker: Pick<EventBroker, "subscribeAll">;
  remoteEvents?: Pick<RemoteEventsHub, "subscribe">;
  sessions: Pick<SessionRepository, "getById" | "listActiveByLastActivity">;
  projects: Pick<ProjectRepository, "getById">;
  approvals: Pick<ApprovalRepository, "listPendingOrDeciding" | "getById">;
  events: Pick<EventRepository, "listRunStatusEventsForSessions">;
  delegations?: Pick<DelegationRepository, "listAwaitingVerdict">;
  reviews?: Pick<ReviewRepository, "listAwaitingHandback">;
  /** 当前登录的需求服务用户 ID；未登录时返回 null（不产生 @ 我与改动提案项）。 */
  currentUserId?: () => string | null;
  agentName?: (agentId: string) => string;
  ownerLocale?: () => Locale;
  now?: () => number;
  /** 默认 true；单测可按需关闭自动恢复。 */
  recoverOnStart?: boolean;
}

interface AttentionEntry {
  id: string;
  kind: AttentionItemKind;
  createdAt: number;
  url: string;
  sessionId?: string;
  roomId?: string;
  roomMessageSeq?: number;
  approvalId?: string;
  directAction: AttentionDirectAction;
  render(t: ServerMessages): { title: string; summary: string };
}

/**
 * 服务端「需要我」统一汇总（手机端适配技术设计 7.1）：
 * 订阅本机会话事件（EventBroker）与房间事件（RemoteEventsHub），维护 6 类待处理项，
 * 启动时从 SQLite 恢复未处理项；顶栏铃铛、角标与网页推送共用同一份口径。
 */
export class AttentionService {
  private readonly items = new Map<string, AttentionEntry>();
  private readonly listeners = new Set<AttentionListener>();
  private readonly roomMeta = new Map<string, { name: string; projectId: string }>();
  private readonly lastReadSeqByRoom = new Map<string, number>();
  private readonly unsubscribes: Array<() => void> = [];

  constructor(private readonly deps: AttentionServiceDependencies) {
    if (deps.recoverOnStart !== false) {
      this.recover();
    }
    this.unsubscribes.push(deps.broker.subscribeAll((event) => this.onLocalEvent(event)));
    if (deps.remoteEvents !== undefined) {
      this.unsubscribes.push(deps.remoteEvents.subscribe((signal) => this.onRemoteSignal(signal)));
    }
  }

  /** 返回当前所有「需要我」项（按紧急程度 + 时间倒序）及总数。 */
  list(locale?: Locale): AttentionResponse {
    this.pruneInactiveSessions();
    const t = messagesFor(locale ?? this.defaultLocale());
    const rendered = [...this.items.values()]
      .sort(compareEntries)
      .map((entry) => renderEntry(entry, t));
    return { items: rendered, count: rendered.length };
  }

  count(): number {
    this.pruneInactiveSessions();
    return this.items.size;
  }

  has(id: string): boolean {
    const entry = this.items.get(id);
    if (entry === undefined) return false;
    if (entry.sessionId !== undefined && this.isSessionInactive(entry.sessionId)) {
      this.removeEntry(id, true);
      return false;
    }
    return true;
  }

  get(id: string, locale?: Locale): AttentionItemDto | null {
    if (!this.has(id)) return null;
    const entry = this.items.get(id);
    if (entry === undefined) return null;
    return renderEntry(entry, messagesFor(locale ?? this.defaultLocale()));
  }

  /** 订阅新增 / 消失变化（推送服务使用）。 */
  subscribe(listener: AttentionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 标记房间已读到指定消息序号，移除该房间内所有不晚于此序号的 @ 我项。 */
  markRoomRead(roomId: string, upToSeq: number): void {
    if (!Number.isFinite(upToSeq)) return;
    const prev = this.lastReadSeqByRoom.get(roomId) ?? 0;
    if (upToSeq > prev) {
      this.lastReadSeqByRoom.set(roomId, upToSeq);
    }
    const effectiveSeq = Math.max(prev, upToSeq);
    for (const [id, entry] of [...this.items.entries()]) {
      if (
        entry.kind === "room_mention" &&
        entry.roomId === roomId &&
        entry.roomMessageSeq !== undefined &&
        entry.roomMessageSeq <= effectiveSeq
      ) {
        this.removeEntry(id, true);
      }
    }
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribes.splice(0)) {
      unsubscribe();
    }
    this.listeners.clear();
  }

  /** 启动时从本机数据库恢复待审批、失败回合、待验收委派、已提交评审。 */
  private recover(): void {
    // 1. 待审批
    for (const approval of this.deps.approvals.listPendingOrDeciding()) {
      const session = this.deps.sessions.getById(approval.sessionId);
      if (session !== null && isInactiveSessionRecord(session)) continue;
      this.setEntry(this.buildApprovalEntry(approval, session), false);
    }

    // 2. 失败回合
    const activeSessions = this.deps.sessions.listActiveByLastActivity(RECOVERY_SESSION_LIMIT);
    const sessionIds = activeSessions.map((session) => session.id);
    const runEvents = this.deps.events.listRunStatusEventsForSessions(sessionIds);
    const runStatuses = reduceSessionRunStatuses(sessionIds, runEvents);
    const latestFailedTs = new Map<string, number>();
    for (const ev of runEvents) {
      if (ev.type === "turn.start-failed" || (ev.type === "turn.completed" && ev.turnStatus === "failed")) {
        if (ev.ts !== undefined) {
          latestFailedTs.set(ev.sessionId, Math.max(latestFailedTs.get(ev.sessionId) ?? 0, ev.ts));
        }
      }
    }
    for (const session of activeSessions) {
      const summary = runStatuses.get(session.id);
      if (summary?.lastTurnOutcome !== "failed" || summary.running) continue;
      const createdAt = latestFailedTs.get(session.id) ?? session.lastActivityAt ?? session.updatedAt;
      this.setEntry(this.buildFailedTurnEntry(session.id, session, createdAt, null), false);
    }

    // 3. 委派待验收
    for (const delegation of this.deps.delegations?.listAwaitingVerdict() ?? []) {
      const parent = this.deps.sessions.getById(delegation.parentSessionId);
      if (parent !== null && isInactiveSessionRecord(parent)) continue;
      this.setEntry(this.buildDelegationEntryFromRecord(delegation), false);
    }

    // 4. 评审意见待处理
    const since = this.now() - PENDING_REVIEW_WINDOW_MS;
    for (const review of this.deps.reviews?.listAwaitingHandback(since) ?? []) {
      const target = this.deps.sessions.getById(review.targetSessionId);
      if (target !== null && isInactiveSessionRecord(target)) continue;
      this.setEntry(this.buildReviewEntryFromRecord(review, target), false);
    }
  }

  private onLocalEvent(event: EventEnvelope<string, JsonValue>): void {
    switch (event.type) {
      case "approval.requested":
        this.handleApprovalRequested(event);
        return;
      case "approval.resolved":
      case "approval.orphaned":
      case "approval.delivery-failed":
        this.handleApprovalEnded(event);
        return;
      case "turn.started":
        this.removeEntry(failedTurnId(event.sessionId), true);
        return;
      case "turn.completed":
        this.handleTurnCompleted(event);
        return;
      case "turn.start-failed":
        this.handleTurnStartFailed(event);
        return;
      case "delegation.updated":
        this.handleDelegationUpdated(event);
        return;
      case "review.updated":
        this.handleReviewUpdated(event);
        return;
      default:
        return;
    }
  }

  private handleApprovalRequested(event: EventEnvelope<string, JsonValue>): void {
    const payload = asRecord(event.payload);
    if (payload === null) return;
    const approvalId = asString(payload["approvalId"]);
    if (approvalId === null) return;
    const session = this.deps.sessions.getById(event.sessionId);
    if (session !== null && isInactiveSessionRecord(session)) return;
    const record = this.deps.approvals.getById(approvalId);
    const kind = parseApprovalKind(payload["kind"]) ?? record?.kind ?? "other";
    const entry = this.buildApprovalEntryFromData({
      approvalId,
      sessionId: event.sessionId,
      kind,
      payload: event.payload,
      createdAt: event.ts,
      session,
    });
    this.setEntry(entry, true);
  }

  private handleApprovalEnded(event: EventEnvelope<string, JsonValue>): void {
    const payload = asRecord(event.payload);
    const approvalId = payload === null ? null : asString(payload["approvalId"]);
    if (approvalId === null) return;
    this.removeEntry(approvalAttentionId(approvalId), true);
  }

  private handleTurnCompleted(event: EventEnvelope<string, JsonValue>): void {
    const payload = asRecord(event.payload);
    const turn = payload === null ? null : asRecord(payload["turn"]);
    const status = turn === null ? null : asString(turn["status"]);
    if (status === "failed") {
      const session = this.deps.sessions.getById(event.sessionId);
      if (session !== null && isInactiveSessionRecord(session)) return;
      const reason = extractErrorReason(turn) ?? extractErrorReason(payload);
      this.setEntry(this.buildFailedTurnEntry(event.sessionId, session, event.ts, reason), true);
      return;
    }
    this.removeEntry(failedTurnId(event.sessionId), true);
  }

  private handleTurnStartFailed(event: EventEnvelope<string, JsonValue>): void {
    const session = this.deps.sessions.getById(event.sessionId);
    if (session !== null && isInactiveSessionRecord(session)) return;
    const payload = asRecord(event.payload);
    const reason = extractErrorReason(payload);
    this.setEntry(this.buildFailedTurnEntry(event.sessionId, session, event.ts, reason), true);
  }

  private handleDelegationUpdated(event: EventEnvelope<string, JsonValue>): void {
    const dto = event.payload as unknown as Partial<DelegationDto> | null;
    if (dto === null || typeof dto !== "object" || typeof dto.id !== "string") return;
    const id = delegationAttentionId(dto.id);
    if (dto.status === "completed" && (dto.verdict === null || dto.verdict === undefined)) {
      const parentSessionId = typeof dto.parentSessionId === "string" ? dto.parentSessionId : event.sessionId;
      const parent = this.deps.sessions.getById(parentSessionId);
      if (parent !== null && isInactiveSessionRecord(parent)) return;
      const agentName =
        typeof dto.agentName === "string" && dto.agentName !== ""
          ? dto.agentName
          : this.agentNameOf(typeof dto.agentId === "string" ? dto.agentId : "agent");
      const task = typeof dto.task === "string" ? dto.task : "";
      const createdAt = dto.finishedAt ?? dto.updatedAt ?? event.ts;
      this.setEntry(
        {
          id,
          kind: "delegation_verdict",
          createdAt,
          url: `/sessions/${encodeURIComponent(parentSessionId)}`,
          sessionId: parentSessionId,
          directAction: null,
          render: (t) => ({
            title: t.attention.delegationVerdictTitle(agentName),
            summary: clipOneLine(task, SUMMARY_MAX) || (parent?.title ?? t.attention.unnamedSession),
          }),
        },
        true,
      );
      return;
    }
    this.removeEntry(id, true);
  }

  private handleReviewUpdated(event: EventEnvelope<string, JsonValue>): void {
    const dto = event.payload as unknown as Partial<ReviewDto> | null;
    if (dto === null || typeof dto !== "object" || typeof dto.id !== "string") return;
    const id = reviewAttentionId(dto.id);
    const findingsCount = Array.isArray(dto.findings) ? dto.findings.length : 0;
    const appliedCount = Array.isArray(dto.appliedFindingIds) ? dto.appliedFindingIds.length : 0;
    if (dto.status === "submitted" && findingsCount > 0 && appliedCount === 0) {
      const targetSessionId = typeof dto.targetSessionId === "string" ? dto.targetSessionId : event.sessionId;
      const target = this.deps.sessions.getById(targetSessionId);
      if (target !== null && isInactiveSessionRecord(target)) return;
      const createdAt = dto.finishedAt ?? dto.updatedAt ?? event.ts;
      this.setEntry(
        {
          id,
          kind: "review",
          createdAt,
          url: `/sessions/${encodeURIComponent(targetSessionId)}`,
          sessionId: targetSessionId,
          directAction: null,
          render: (t) => ({
            title: t.attention.reviewTitle(findingsCount),
            summary: target?.title ?? t.attention.unnamedSession,
          }),
        },
        true,
      );
      return;
    }
    this.removeEntry(id, true);
  }

  private onRemoteSignal(signal: RemoteEventsSignal): void {
    if (signal.type !== "event" || signal.event.event !== ROOM_SSE_EVENT_NAME) return;
    let roomEvent: RoomEventDto;
    try {
      roomEvent = JSON.parse(signal.event.data) as RoomEventDto;
    } catch {
      return;
    }
    if (roomEvent === null || typeof roomEvent !== "object") return;
    if (roomEvent.room !== undefined && typeof roomEvent.room.id === "string") {
      this.roomMeta.set(roomEvent.room.id, {
        name: roomEvent.room.name,
        projectId: roomEvent.room.projectId,
      });
      if (typeof roomEvent.room.viewer?.lastReadSeq === "number") {
        this.markRoomRead(roomEvent.room.id, roomEvent.room.viewer.lastReadSeq);
      }
    }
    if (roomEvent.type === "room.message" && roomEvent.message !== undefined) {
      this.handleRoomMessage(roomEvent, roomEvent.message);
      return;
    }
    if (roomEvent.type === "room.change_proposal" && roomEvent.proposal !== undefined) {
      this.handleChangeProposal(roomEvent, roomEvent.proposal);
    }
  }

  private handleRoomMessage(roomEvent: RoomEventDto, message: RoomMessageDto): void {
    const me = this.currentUserId();
    if (me === null) return;
    // 自己发的消息不提醒自己。
    if (message.authorKind === "user" && message.author?.id === me) return;
    const mentionsMe =
      Array.isArray(message.mentions) &&
      message.mentions.some((mention) => (mention.kind === "user" && mention.id === me) || mention.kind === "all");
    if (!mentionsMe) return;

    const roomId = message.roomId || roomEvent.roomId;
    if (!roomId) return;
    const readSeq = this.lastReadSeqByRoom.get(roomId) ?? 0;
    if (message.seq <= readSeq) return;

    const cached = this.roomMeta.get(roomId);
    const projectId = roomEvent.projectId ?? roomEvent.room?.projectId ?? cached?.projectId ?? null;
    const roomName = roomEvent.room?.name ?? cached?.name ?? null;
    const authorName =
      message.author?.displayName ??
      message.agent?.label ??
      null;
    const excerpt = clipOneLine(message.body, ROOM_MENTION_SUMMARY_MAX);
    const url =
      projectId !== null
        ? `/p/${encodeURIComponent(projectId)}/rooms/${encodeURIComponent(roomId)}?message=${encodeURIComponent(message.id)}`
        : `/rooms/${encodeURIComponent(roomId)}?message=${encodeURIComponent(message.id)}`;
    const parsedTime = Date.parse(message.createdAt);
    const createdAt = Number.isFinite(parsedTime) ? parsedTime : this.now();

    this.setEntry(
      {
        id: roomMentionId(roomId, message.id),
        kind: "room_mention",
        createdAt,
        url,
        roomId,
        roomMessageSeq: message.seq,
        directAction: null,
        render: (t) => ({
          title:
            roomName !== null && roomName !== ""
              ? t.attention.roomMentionTitle(authorName ?? t.attention.someone, roomName)
              : t.attention.roomMentionNoRoomTitle(authorName ?? t.attention.someone),
          summary: excerpt,
        }),
      },
      true,
    );
  }

  private handleChangeProposal(roomEvent: RoomEventDto, proposal: ChangeProposalDto): void {
    const id = changeProposalAttentionId(proposal.id);
    if (proposal.status === "applied" || proposal.status === "dismissed") {
      this.removeEntry(id, true);
      return;
    }
    if (proposal.status !== "pending") return;

    const me = this.currentUserId();
    if (me === null) return;
    if (roomEvent.room?.viewer?.joined === false) return;
    // 发起人自己不提醒。
    if (proposal.agent?.owner?.id === me) return;

    const roomId = proposal.roomId || roomEvent.roomId;
    if (!roomId) return;
    const cached = this.roomMeta.get(roomId);
    const projectId = roomEvent.projectId ?? roomEvent.room?.projectId ?? cached?.projectId ?? null;
    const roomName = roomEvent.room?.name ?? cached?.name ?? null;
    const messageQuery =
      proposal.replyMessageId !== null && proposal.replyMessageId !== ""
        ? `?message=${encodeURIComponent(proposal.replyMessageId)}`
        : "";
    const url =
      projectId !== null
        ? `/p/${encodeURIComponent(projectId)}/rooms/${encodeURIComponent(roomId)}${messageQuery}`
        : `/rooms/${encodeURIComponent(roomId)}${messageQuery}`;
    const parsedTime = Date.parse(proposal.createdAt);
    const createdAt = Number.isFinite(parsedTime) ? parsedTime : this.now();

    this.setEntry(
      {
        id,
        kind: "change_proposal",
        createdAt,
        url,
        roomId,
        directAction: null,
        render: (t) => ({
          title: t.attention.changeProposalTitle,
          summary: roomName || proposal.title || t.attention.unnamedRoom,
        }),
      },
      true,
    );
  }

  private buildApprovalEntry(approval: ApprovalRecord, session: SessionRecord | null): AttentionEntry {
    return this.buildApprovalEntryFromData({
      approvalId: approval.id,
      sessionId: approval.sessionId,
      kind: approval.kind,
      payload: approval.requestPayload,
      createdAt: approval.requestedAt,
      session,
    });
  }

  private buildApprovalEntryFromData(input: {
    approvalId: string;
    sessionId: string;
    kind: ApprovalKind;
    payload: JsonValue;
    createdAt: number;
    session: SessionRecord | null;
  }): AttentionEntry {
    const workspaceRoot = this.workspaceRootFor(input.session);
    const directAction = evaluateApprovalDirectAction({
      kind: input.kind,
      payload: input.payload,
      approvalMode: input.session?.approvalMode,
      workspaceRoot,
    });
    const toolCall = toolCallConfirmationOf(input.payload);
    const agent = toolCall?.agentName ?? this.agentNameOf(input.session?.agentId ?? "codex");
    const detail = extractApprovalSummary(input.payload);
    const sessionTitle = input.session?.title ?? null;

    return {
      id: approvalAttentionId(input.approvalId),
      kind: "approval",
      createdAt: input.createdAt,
      url: `/sessions/${encodeURIComponent(input.sessionId)}`,
      sessionId: input.sessionId,
      approvalId: input.approvalId,
      directAction,
      render: (t) => {
        const title =
          toolCall !== null
            ? t.attention.approvalToolTitle(agent)
            : input.kind === "command"
              ? t.attention.approvalCommandTitle(agent)
              : input.kind === "file-change"
                ? t.attention.approvalFileTitle(agent)
                : input.kind === "permissions"
                  ? t.attention.approvalPermissionTitle(agent)
                  : t.attention.approvalGenericTitle(agent);
        const parts: string[] = [];
        if (detail !== null && detail !== "") parts.push(detail);
        if (sessionTitle !== null && sessionTitle !== "") parts.push(sessionTitle);
        return {
          title,
          summary: parts.length > 0 ? parts.join(" · ") : t.attention.unnamedSession,
        };
      },
    };
  }

  private buildFailedTurnEntry(
    sessionId: string,
    session: SessionRecord | null,
    createdAt: number,
    reason: string | null,
  ): AttentionEntry {
    const sessionTitle = session?.title ?? null;
    const cleanReason = reason === null ? null : clipOneLine(reason, SUMMARY_MAX);
    return {
      id: failedTurnId(sessionId),
      kind: "failed_turn",
      createdAt,
      url: `/sessions/${encodeURIComponent(sessionId)}`,
      sessionId,
      directAction: null,
      render: (t) => {
        const titlePart = sessionTitle ?? t.attention.unnamedSession;
        return {
          title: t.attention.failedTurnTitle,
          summary: cleanReason ? `${titlePart} · ${cleanReason}` : titlePart,
        };
      },
    };
  }

  private buildDelegationEntryFromRecord(record: DelegationRecord): AttentionEntry {
    const agentName = this.agentNameOf(record.agentId);
    const task = clipOneLine(record.task, SUMMARY_MAX);
    return {
      id: delegationAttentionId(record.id),
      kind: "delegation_verdict",
      createdAt: record.finishedAt ?? record.updatedAt,
      url: `/sessions/${encodeURIComponent(record.parentSessionId)}`,
      sessionId: record.parentSessionId,
      directAction: null,
      render: (t) => ({
        title: t.attention.delegationVerdictTitle(agentName),
        summary: task || t.attention.unnamedSession,
      }),
    };
  }

  private buildReviewEntryFromRecord(record: ReviewRecord, target: SessionRecord | null): AttentionEntry {
    const findingsCount = record.findings?.length ?? 0;
    return {
      id: reviewAttentionId(record.id),
      kind: "review",
      createdAt: record.finishedAt ?? record.updatedAt,
      url: `/sessions/${encodeURIComponent(record.targetSessionId)}`,
      sessionId: record.targetSessionId,
      directAction: null,
      render: (t) => ({
        title: t.attention.reviewTitle(findingsCount),
        summary: target?.title ?? t.attention.unnamedSession,
      }),
    };
  }

  private setEntry(entry: AttentionEntry, emit: boolean): void {
    const existed = this.items.has(entry.id);
    this.items.set(entry.id, entry);
    if (emit && !existed) {
      const rendered = renderEntry(entry, messagesFor(this.defaultLocale()));
      this.notify({ type: "added", item: rendered });
    }
  }

  private removeEntry(id: string, emit: boolean): void {
    const existing = this.items.get(id);
    if (existing === undefined) return;
    this.items.delete(id);
    if (emit) {
      this.notify({
        type: "removed",
        id: existing.id,
        kind: existing.kind,
        ...(existing.sessionId === undefined ? {} : { sessionId: existing.sessionId }),
        ...(existing.roomId === undefined ? {} : { roomId: existing.roomId }),
      });
    }
  }

  private notify(event: AttentionChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个监听者出错不影响其他监听者。
      }
    }
  }

  private pruneInactiveSessions(): void {
    for (const [id, entry] of [...this.items.entries()]) {
      if (entry.sessionId !== undefined && this.isSessionInactive(entry.sessionId)) {
        this.removeEntry(id, true);
      }
    }
  }

  private isSessionInactive(sessionId: string): boolean {
    const session = this.deps.sessions.getById(sessionId);
    return session !== null && isInactiveSessionRecord(session);
  }

  private workspaceRootFor(session: SessionRecord | null): string | null {
    if (session === null) return null;
    if (typeof session.workspacePath === "string" && session.workspacePath !== "") {
      return session.workspacePath;
    }
    return this.deps.projects.getById(session.projectId)?.rootPath ?? null;
  }

  private currentUserId(): string | null {
    const id = this.deps.currentUserId?.() ?? null;
    return typeof id === "string" && id.trim() !== "" ? id : null;
  }

  private agentNameOf(agentId: string): string {
    return this.deps.agentName?.(agentId) ?? agentId;
  }

  private defaultLocale(): Locale {
    return this.deps.ownerLocale?.() ?? "zh-CN";
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

/** 允许在列表卡片上直接批准的会话审批档白名单（拿不准一律不允许）。 */
const ALLOWED_DIRECT_APPROVAL_MODES = new Set<string>(["ask", "auto", "readonly"]);

/**
 * 需求 R12 判定：是否允许在「我的工作」/「需要我」列表卡片上直接批准。
 * 原则：拿不准就不允许（返回 null）。
 * 只有审批档在白名单内、存在有效工作目录、不是 SuDuo 写工具 / 运维 / 生产工具、
 * 不含额外权限申请，且命令或文件改动涉及的 cwd 与路径全部位于工作目录真实路径内，
 * 才返回 `"approve"`；其余一律 `null`。
 */
export function evaluateApprovalDirectAction(input: {
  kind: ApprovalKind;
  payload: JsonValue;
  approvalMode: SessionApprovalMode | null | undefined;
  workspaceRoot: string | null;
}): AttentionDirectAction {
  if (typeof input.approvalMode !== "string" || !ALLOWED_DIRECT_APPROVAL_MODES.has(input.approvalMode)) {
    return null;
  }
  if (input.workspaceRoot === null || input.workspaceRoot.trim() === "") return null;
  try {
    realpathSync(resolve(input.workspaceRoot));
  } catch {
    return null;
  }
  if (toolCallConfirmationOf(input.payload) !== null) return null;
  if (isSuDuoOrOpsToolPayload(input.payload)) return null;
  if (hasElevatedRequestFields(input.payload)) return null;

  const cwdCheck = validatePayloadCwds(input.payload, input.workspaceRoot);
  if (!cwdCheck.ok) return null;

  if (input.kind === "command") {
    const commandPaths = extractCommandPaths(input.payload);
    if (commandPaths === null) return null;
    for (const candidate of commandPaths) {
      if (!isPathInsideWorkspace(input.workspaceRoot, candidate, cwdCheck.cwd)) return null;
    }
    return "approve";
  }
  if (input.kind === "file-change") {
    const paths = extractFileChangePaths(input.payload);
    if (paths === null || paths.length === 0) return null;
    for (const candidate of paths) {
      if (!isPathInsideWorkspace(input.workspaceRoot, candidate, cwdCheck.cwd)) return null;
    }
    return "approve";
  }
  return null;
}

function isSuDuoOrOpsToolPayload(payload: JsonValue): boolean {
  const obj = asRecord(payload);
  if (obj === null) return false;
  if (obj["suDuoTool"] !== undefined && obj["suDuoTool"] !== null) return true;
  if (obj["toolCall"] !== undefined && obj["toolCall"] !== null) return true;
  if (obj["ops"] !== undefined && obj["ops"] !== null) return true;
  const nativeMethod = asString(obj["nativeMethod"]);
  if (nativeMethod === SUDUO_TOOL_NATIVE_METHOD || nativeMethod === SUDUO_TOOL_CONFIRM_METHOD) {
    return true;
  }
  const display = asRecord(obj["display"]);
  const request = asRecord(obj["request"]);
  for (const toolName of [
    asString(display?.["toolName"]),
    asString(request?.["toolName"]),
    asString(request?.["tool"]),
  ]) {
    if (toolName !== null && isOpsOrProdToolName(toolName)) return true;
  }
  return false;
}

function isOpsOrProdToolName(toolName: string): boolean {
  const normalized = toolName.trim();
  if (normalized === "") return false;
  if (isSuDuoOpsToolName(normalized) || isSuDuoOpsToolName("suduo_" + normalized)) {
    return true;
  }
  return (
    /^(?:mcp__.+__)?(?:suduo_)?(?:ops_|mysql_|ssh_)/i.test(normalized) ||
    /(?:^|[_./:-])prod(?:uction)?(?:$|[_./:-])/i.test(normalized)
  );
}

/** 载荷的 request 中若带有额外权限、网络审批或目录授权字段（任一非空），保守拒绝直接批准。 */
function hasElevatedRequestFields(payload: JsonValue): boolean {
  const obj = asRecord(payload);
  if (obj === null) return false;
  const request = asRecord(obj["request"]);
  if (request === null) return false;
  return (
    hasNonEmptyValue(request["additionalPermissions"]) ||
    hasNonEmptyValue(request["networkApprovalContext"]) ||
    hasNonEmptyValue(request["grantRoot"])
  );
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** 校验载荷里存在的 display.cwd / request.cwd 是否都在工作目录内，并返回可用的 cwd。 */
function validatePayloadCwds(
  payload: JsonValue,
  workspaceRoot: string,
): { ok: true; cwd?: string } | { ok: false } {
  const obj = asRecord(payload);
  if (obj === null) return { ok: false };
  const display = asRecord(obj["display"]);
  const request = asRecord(obj["request"]);
  let effectiveCwd: string | undefined;
  for (const raw of [display?.["cwd"], request?.["cwd"]]) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string" || raw.trim() === "") return { ok: false };
    if (!isPathInsideWorkspace(workspaceRoot, raw)) return { ok: false };
    if (effectiveCwd === undefined) effectiveCwd = raw;
  }
  return effectiveCwd === undefined ? { ok: true } : { ok: true, cwd: effectiveCwd };
}

/** 从命令审批载荷里提取可能出现的路径列表（含 Claude blockedPath 写入的 display.paths）；非法项返回 null。 */
function extractCommandPaths(payload: JsonValue): string[] | null {
  const obj = asRecord(payload);
  if (obj === null) return null;
  const collected: string[] = [];
  const addPath = (value: unknown): boolean => {
    if (typeof value !== "string" || value.trim() === "") return false;
    collected.push(value);
    return true;
  };

  const display = asRecord(obj["display"]);
  if (display !== null && display["paths"] !== undefined && display["paths"] !== null) {
    if (!Array.isArray(display["paths"])) return null;
    for (const item of display["paths"]) {
      if (!addPath(item)) return null;
    }
  }
  const request = asRecord(obj["request"]);
  if (request !== null) {
    if (request["paths"] !== undefined && request["paths"] !== null) {
      if (!Array.isArray(request["paths"])) return null;
      for (const item of request["paths"]) {
        if (!addPath(item)) return null;
      }
    }
    if (request["path"] !== undefined && request["path"] !== null) {
      if (!addPath(request["path"])) return null;
    }
  }

  return [...new Set(collected)];
}

/** 从文件改动审批载荷里提取全部目标路径；遇到非法/空路径返回 null（保守拒绝直接批准）。 */
function extractFileChangePaths(payload: JsonValue): string[] | null {
  const obj = asRecord(payload);
  if (obj === null) return null;
  const collected: string[] = [];
  const addPath = (value: unknown): boolean => {
    if (typeof value !== "string" || value.trim() === "") return false;
    collected.push(value);
    return true;
  };

  const display = asRecord(obj["display"]);
  if (display !== null && display["paths"] !== undefined && display["paths"] !== null) {
    if (!Array.isArray(display["paths"])) return null;
    for (const item of display["paths"]) {
      if (!addPath(item)) return null;
    }
  }
  const request = asRecord(obj["request"]);
  if (request !== null) {
    if (request["paths"] !== undefined && request["paths"] !== null) {
      if (!Array.isArray(request["paths"])) return null;
      for (const item of request["paths"]) {
        if (!addPath(item)) return null;
      }
    }
    const fileChanges = asRecord(request["fileChanges"]);
    if (fileChanges !== null) {
      for (const key of Object.keys(fileChanges)) {
        if (!addPath(key)) return null;
      }
    }
    if (request["path"] !== undefined && request["path"] !== null) {
      if (!addPath(request["path"])) return null;
    }
  }

  return [...new Set(collected)];
}

/**
 * 基于真实路径判断目标路径是否位于工作目录内（命令与文件改动共用）：
 * - 以 `~` 开头、或带 `..` 段的一律判为不在内；
 * - 相对路径优先相对已验证的 cwd 解析，否则相对工作目录；
 * - 工作目录与目标路径均按 realpathSync 规范化（目标不存在时取最近存在的祖先目录），防符号链接逃逸；
 * - 任一 realpathSync 异常均保守判为不在内。
 */
function isPathInsideWorkspace(workspaceRoot: string, targetPath: string, cwd?: string): boolean {
  const trimmedRoot = workspaceRoot.trim();
  const trimmedTarget = targetPath.trim();
  if (trimmedRoot === "" || trimmedTarget === "") return false;
  if (trimmedTarget.startsWith("~")) return false;
  // 带 `..` 段的路径一律不直接批准：目标还不存在时只能按字面解析，`软链/../x` 会被字面折叠回工作目录内。
  if (trimmedTarget.split(/[\\/]/u).includes("..")) return false;

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(trimmedRoot));
  } catch {
    return false;
  }

  let baseDir = canonicalRoot;
  if (cwd !== undefined) {
    const trimmedCwd = cwd.trim();
    if (trimmedCwd === "" || trimmedCwd.startsWith("~")) return false;
    const resolvedCwd = resolveRealPathWithExistingFallback(canonicalRoot, trimmedCwd);
    if (resolvedCwd === null || !isResolvedPathInside(canonicalRoot, resolvedCwd)) {
      return false;
    }
    baseDir = resolvedCwd;
  }

  const resolvedTarget = resolveRealPathWithExistingFallback(baseDir, trimmedTarget);
  if (resolvedTarget === null) return false;
  return isResolvedPathInside(canonicalRoot, resolvedTarget);
}

function resolveRealPathWithExistingFallback(baseDir: string, targetPath: string): string | null {
  // 先对未词法折叠的拼接路径尝试 realpathSync，避免 `symlink/..` 被 path.resolve 提前抵消。
  const rawCandidate = isAbsolute(targetPath) ? targetPath : `${baseDir}${sep}${targetPath}`;
  try {
    return realpathSync(rawCandidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      return null;
    }
  }
  return resolveRealPathOfNonexistent(resolve(baseDir, targetPath));
}

function resolveRealPathOfNonexistent(normalizedPath: string): string | null {
  let current = normalizedPath;
  const missingSegments: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      if (missingSegments.length === 0) return real;
      return resolve(real, ...missingSegments.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        return null;
      }
      // 悬空符号链接本身存在但目标缺失，不能越过它继续往父目录回退。
      try {
        lstatSync(current);
        return null;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
          return null;
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        return null;
      }
      missingSegments.push(basename(current));
      current = parent;
    }
  }
}

function isResolvedPathInside(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function extractApprovalSummary(payload: JsonValue): string | null {
  const toolCall = toolCallConfirmationOf(payload);
  if (toolCall !== null) {
    if (toolCall.ops !== undefined) {
      return clipOneLine(`${toolCall.ops.account.name} · ${toolCall.ops.statement}`, SUMMARY_MAX);
    }
    return clipOneLine(toolCall.upstreamTool ?? toolCall.tool, SUMMARY_MAX);
  }
  const obj = asRecord(payload);
  if (obj === null) return null;
  const display = asRecord(obj["display"]);
  const request = asRecord(obj["request"]);
  const command = asString(display?.["command"]) ?? asString(request?.["command"]);
  if (command !== null) return clipOneLine(command, SUMMARY_MAX);
  const paths = extractFileChangePaths(payload);
  if (paths !== null && paths.length > 0) {
    return clipOneLine(paths.join(", "), SUMMARY_MAX);
  }
  const reason = asString(display?.["reason"]) ?? asString(request?.["reason"]);
  if (reason !== null) return clipOneLine(reason, SUMMARY_MAX);
  const toolName = asString(display?.["toolName"]) ?? asString(request?.["toolName"]);
  if (toolName !== null) return clipOneLine(toolName, SUMMARY_MAX);
  return null;
}

function extractErrorReason(obj: Record<string, JsonValue> | null): string | null {
  if (obj === null) return null;
  const error = obj["error"];
  if (typeof error === "string" && error.trim() !== "") return error;
  const errorObj = asRecord(error);
  if (errorObj !== null) {
    const msg = asString(errorObj["message"]);
    if (msg !== null) return msg;
  }
  return asString(obj["message"]);
}

function renderEntry(entry: AttentionEntry, t: ServerMessages): AttentionItemDto {
  const { title, summary } = entry.render(t);
  return {
    id: entry.id,
    kind: entry.kind,
    title,
    summary,
    url: entry.url,
    createdAt: entry.createdAt,
    ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
    ...(entry.roomId === undefined ? {} : { roomId: entry.roomId }),
    ...(entry.approvalId === undefined ? {} : { approvalId: entry.approvalId }),
    directAction: entry.directAction,
  };
}

function compareEntries(left: AttentionEntry, right: AttentionEntry): number {
  return (
    KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind] ||
    right.createdAt - left.createdAt ||
    left.id.localeCompare(right.id)
  );
}

function isInactiveSessionRecord(session: SessionRecord): boolean {
  return session.kind === "room_task" || session.state === "archived" || session.state === "deleted";
}

function parseApprovalKind(value: unknown): ApprovalKind | null {
  return value === "command" || value === "file-change" || value === "permissions" || value === "other"
    ? value
    : null;
}

function asRecord(value: unknown): Record<string, JsonValue> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function clipOneLine(text: string, max: number): string {
  const flat = Array.from(text.replace(/\s+/gu, " ").trim());
  if (flat.length <= max) return flat.join("");
  return flat.slice(0, max - 1).join("") + "…";
}

function approvalAttentionId(approvalId: string): string {
  return `approval:${approvalId}`;
}

function failedTurnId(sessionId: string): string {
  return `failed_turn:${sessionId}`;
}

function delegationAttentionId(delegationId: string): string {
  return `delegation_verdict:${delegationId}`;
}

function reviewAttentionId(reviewId: string): string {
  return `review:${reviewId}`;
}

function roomMentionId(roomId: string, messageId: string): string {
  return `room_mention:${roomId}:${messageId}`;
}

function changeProposalAttentionId(proposalId: string): string {
  return `change_proposal:${proposalId}`;
}
