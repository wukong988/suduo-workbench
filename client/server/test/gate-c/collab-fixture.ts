import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AGENT_SHARE_DURATIONS,
  CHANGE_PROPOSAL_OPERATIONS,
  CHANGE_PROPOSAL_DECISIONS,
  EXTERNAL_SITES,
  EXTERNAL_WRITE_OPERATIONS,
  ROOM_SHARE_CARD_KINDS,
  ROOM_SHARE_CARD_SUMMARY_MAX,
  agentKindName,
  agentRunReasonFallback,
  changeProposalAppliedFallback,
  changeProposalStatus,
  type AgentDto,
  type AgentRunCloudReasonCode,
  type AgentRunDetailDto,
  type AgentRunStatus,
  type AgentRunSummaryDto,
  type AgentRunTextParams,
  type AgentShareDto,
  type AgentShareDuration,
  type AgentSummaryDto,
  type ChangeProposalActivityDto,
  type ChangeProposalDecision,
  type ChangeProposalDecisionDto,
  type ChangeProposalDto,
  type ChangeProposalFieldDto,
  type ChangeProposalOperation,
  type ChangeProposalResultDto,
  type DisconnectProjectExternalBoardResponse,
  type ExternalFieldMapping,
  type ExternalItemActivityAction,
  type ExternalItemActivityEntryDto,
  type ExternalItemChangedPart,
  type ExternalItemDto,
  type ExternalSite,
  type ExternalTableRefDto,
  type ExternalUserDto,
  type ExternalWriteOperation,
  type ExternalWriteRecordDto,
  type GetProjectExternalBoardResponse,
  type ListAgentRunsResponse,
  type ListAgentShareRequestsResponse,
  type ListAgentSharesResponse,
  type ListAgentsResponse,
  type ListChangeProposalsResponse,
  type ListExternalItemActivityResponse,
  type ListExternalItemsResponse,
  type ListRoomMembersResponse,
  type ListRoomMessagesResponse,
  type ListRoomsResponse,
  type ListSessionSharesResponse,
  type ProjectDto,
  type ProjectExternalBoardDto,
  type PublishRoomShareCardResponse,
  type RequirementsEventType,
  type RoomDto,
  type RoomEventDto,
  type RoomExternalItemRefDto,
  type RoomKind,
  type RoomLastMessageDto,
  type RoomMentionDto,
  type RoomMessageDto,
  type RoomMessageSystemContent,
  type RoomShareCardContent,
  type RoomShareCardDto,
  type RoomShareCardExcerptContent,
  type RoomShareCardKind,
  type RoomShareCardRoundsContent,
  type RoomShareCardSummaryDto,
  type RoomViewerStateDto,
  type SessionShareClosedReason,
  type SessionShareDto,
  type SessionShareRefDto,
  type SessionShareRequirementRefDto,
  type StartAgentRunResponse,
  type UserSummaryDto,
} from "@suduo/cloud-contracts";
import { fixtureUuid, json, notFound, queryInteger, requestObject, validationError } from "./fixture-http.js";

/**
 * gate-c 假云端的讨论与协作部分（需求看板接入 Lark X7 起从 requirements-service-fixture.ts 拆出来并扩充）：
 * - 讨论：项目默认房间（中文全量与英文冒烟一直在用）+ 挂在外部条目（Lark 的一行）上的讨论；拆分后新发消息会推 `room.message`
 *   房间事件（项目默认房间也推，与远程一致；拆分前完全不推），其余行为与拆分前一致；
 * - Agent 与任务：本机 Agent 登记 / 心跳、共享到讨论、@ Agent 建任务、所有者本机回写（开始 / 进度 / 完成 / 收尾），
 *   推送 `room.run` 等房间事件，让本机服务里真实的房间任务接收器（RoomAgentRunner）在 gate-c 里跑起来；
 * - 外部看板：项目的 Lark 看板配置、外部条目（锚点，LK-n）、SuDuo 动态（写入记录）、讨论里的改动提案与决定记录、
 *   确认写入后的系统消息。
 *
 * 外部看板与 Agent 默认关着（健康检查不声明 `external_board_v1`，Agent 登记回 404，与拆分前一样），
 * 由 Lark 步骤调 `enableExternalBoard()` 打开：在它之前的步骤（视觉基线、无障碍、英文漏翻检查）看到的界面不变。
 * 规则照远程服务写（合并不拒绝、决定只追加、显示状态由决定推出，ADR-0004 / 技术设计 K7），只做 gate-c 用得到的那部分。
 * 与远程已知的差别（对现有步骤无影响）：带 threadRootId 发消息只认话题根（远程会把回复解析回根）；外部讨论里发言即加入但不推
 * `room.members`；`/v2/events` 不发 ready / epoch，也不按 Last-Event-ID 补发（漏掉的 `room.run` 靠房间任务接收器每分钟一次的对账补上）。
 */

export interface CollabFixtureHost {
  project: ProjectDto;
  me: UserSummaryDto;
  users: readonly UserSummaryDto[];
  /** 项目默认房间：id、创建时间与预置的一条同事消息（已读）。 */
  projectRoom: { id: string; createdAt: string; welcome: { id: string; author: UserSummaryDto; body: string; createdAt: string } };
  /** 房间消息里 @ 所有人的兜底文字（与远程服务一致，英文）。 */
  mentionAllLabel: string;
  /** 发一帧需求事件（无名事件，外部看板的 `external_board.changed` / `external_item.changed` 也走这里）。 */
  emitRequirementsEvent(event: { type: RequirementsEventType; externalItemId?: string; what?: ExternalItemChangedPart }): void;
  /** 发一帧房间事件（SSE 事件名 `room`）。 */
  emitRoomEvent(event: Omit<RoomEventDto, "id" | "occurredAt">): void;
  /** 按需求 ID 查项目内需求的简引用（共享需求会话时带出 requirement.number）。 */
  requirementRef?(requirementId: string): SessionShareRequirementRefDto | null;
}

export interface CollabFixture {
  /** 处理讨论、Agent、任务、外部看板、共享会话与分享卡片的请求；不归它管时返回 false。 */
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
  /** 外部看板与 Agent 开着没有（健康检查据此声明 `external_board_v1`）。 */
  externalBoardEnabled(): boolean;
  enableExternalBoard(): void;
  /** 讨论与会话互通开关（健康检查据此声明 `session_shares_v1`、`room_share_cards_v1`）。 */
  roomSessionBridgeEnabled(): boolean;
  enableRoomSessionBridge(): void;
  disableRoomSessionBridge(): void;
  /** 项目默认房间里所有消息的正文（按序号）。 */
  projectRoomMessageBodies(): string[];
  /** 当前接着的外部看板（步骤核对接入结果）。 */
  externalBoard(): ProjectExternalBoardDto | null;
  externalItems(): ExternalItemDto[];
  changeProposals(): ChangeProposalDto[];
  /** 登记过的 Agent（步骤等本机 Agent 登记上）。 */
  agents(): AgentDto[];
  /** 全部 Agent 任务（步骤等房间任务跑完）。 */
  agentRuns(): AgentRunSummaryDto[];
  /** 全部共享会话（含已关闭）。 */
  sessionShares(): SessionShareDto[];
  /** 全部讨论分享卡片（含已撤回）。 */
  shareCards(): RoomShareCardDto[];
  /** 外部讨论里的全部消息（步骤核对回答与系统消息、给英文漏翻检查放过 AI 写的内容）。 */
  externalRoomMessages(): RoomMessageDto[];
}

type StoredMessage = Omit<RoomMessageDto, "runs">;

interface FixtureRoom {
  id: string;
  kind: RoomKind;
  name: string;
  externalItemId: string | null;
  createdBy: UserSummaryDto | null;
  createdAt: string;
  /** 显式成员（外部讨论）：用户 id → 加入时间。项目默认房间所有人都在，不用它。 */
  members: Map<string, string>;
  messages: StoredMessage[];
  /** 当前账号（夹具只有一个登录账号）的已读位置。 */
  lastReadSeq: number;
}

interface FixtureAgent {
  id: string;
  kind: string;
  deviceKey: string;
  deviceName: string;
  lastSeenAt: number;
}

interface FixtureShare {
  id: string;
  roomId: string;
  agentId: string;
  startedAt: string;
  closedAt: string | null;
}

interface FixtureSessionShare {
  id: string;
  roomId: string;
  ownerId: string;
  agentId: string;
  clientKey: string;
  name: string;
  requirement: SessionShareRequirementRefDto | null;
  listed: boolean;
  startedAt: string;
  expiresAt: string | null;
  closedAt: string | null;
  closedReason: SessionShareClosedReason | null;
}

interface FixtureShareCard {
  id: string;
  roomId: string;
  messageId: string;
  kind: RoomShareCardKind;
  title: string;
  sessionLabel: string;
  agentKind: string;
  roundFrom: number;
  roundTo: number;
  summary: string;
  sizeBytes: number;
  content: RoomShareCardContent | null;
  publishedBy: UserSummaryDto;
  publishedAt: string;
  retractedAt: string | null;
  retractedBy: UserSummaryDto | null;
}

interface FixtureRun {
  id: string;
  roomId: string;
  agentId: string;
  sessionShareId: string | null;
  triggerMessageId: string;
  threadRootId: string;
  status: AgentRunStatus;
  progress: string | null;
  progressCode: string | null;
  progressParams: AgentRunTextParams | null;
  contextCode: string | null;
  contextParams: AgentRunTextParams | null;
  summary: string | null;
  replyMessageId: string | null;
  reason: string | null;
  reasonCode: string | null;
  reasonParams: AgentRunTextParams | null;
  stopRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  events: unknown[];
}

interface FixtureProposal {
  id: string;
  roomId: string;
  runId: string;
  externalItemId: string;
  agentId: string;
  operation: ChangeProposalOperation;
  recordId: string | null;
  title: string;
  fields: ChangeProposalFieldDto[];
  validated: boolean;
  createdAt: string;
  decisions: ChangeProposalDecisionDto[];
}

/** 在线判定窗口（与远程服务一致：本机每 30 秒心跳，90 秒内有心跳算在线）。 */
const PRESENCE_WINDOW_MS = 90_000;

export function createCollabFixture(host: CollabFixtureHost): CollabFixture {
  const { project, me, users } = host;
  let enabled = false;
  let bridgeEnabled = false;
  const agentsActive = () => enabled || bridgeEnabled;
  let messageSequence = 700;
  let sequence = 2_000;
  const nextId = () => fixtureUuid((sequence += 1));
  const now = () => new Date().toISOString();

  const rooms = new Map<string, FixtureRoom>();
  rooms.set(host.projectRoom.id, {
    id: host.projectRoom.id,
    kind: "project_default",
    name: project.name,
    externalItemId: null,
    createdBy: null,
    createdAt: host.projectRoom.createdAt,
    members: new Map(),
    messages: [
      {
        id: host.projectRoom.welcome.id,
        roomId: host.projectRoom.id,
        seq: 1,
        clientId: null,
        authorKind: "user",
        author: host.projectRoom.welcome.author,
        agent: null,
        body: host.projectRoom.welcome.body,
        mentions: [],
        threadRootId: null,
        files: [],
        thread: null,
        createdAt: host.projectRoom.welcome.createdAt,
      },
    ],
    // 预置消息已读：侧栏「讨论」不带未读数，中文全量的页面与改动前一致。
    lastReadSeq: 1,
  });
  const agents = new Map<string, FixtureAgent>();
  const shares = new Map<string, FixtureShare>();
  const sessionShares = new Map<string, FixtureSessionShare>();
  const shareCards = new Map<string, FixtureShareCard>();
  const shareCardByMessageId = new Map<string, FixtureShareCard>();
  const runs = new Map<string, FixtureRun>();
  const proposals = new Map<string, FixtureProposal>();
  let board: ProjectExternalBoardDto | null = null;
  const knownTables: ExternalTableRefDto[] = [];
  const items = new Map<string, ExternalItemDto>();
  let nextItemNumber = 1;
  const activity: ExternalItemActivityEntryDto[] = [];

  // ---------- 讨论 ----------

  const lastSeq = (room: FixtureRoom) => room.messages.reduce((max, message) => Math.max(max, message.seq), 0);
  const isMember = (room: FixtureRoom, userId: string) => room.kind === "project_default" || room.members.has(userId);
  const viewerOf = (room: FixtureRoom): RoomViewerStateDto => ({
    joined: isMember(room, me.id),
    lastReadSeq: room.lastReadSeq,
    // 系统消息不计未读（X6）。
    unreadCount: room.messages.filter((message) => message.seq > room.lastReadSeq && message.authorKind !== "system" && message.author?.id !== me.id).length,
    mentionCount: 0,
  });
  const externalRefOf = (itemId: string | null): RoomExternalItemRefDto | null => {
    const item = itemId === null ? undefined : items.get(itemId);
    return item === undefined
      ? null
      : {
          id: item.id,
          number: item.number,
          title: item.titleSnapshot,
          url: item.url,
          source: item.source,
          site: item.site,
          baseToken: item.baseToken,
          tableId: item.tableId,
          recordId: item.recordId,
        };
  };
  const lastMessageOf = (room: FixtureRoom): RoomLastMessageDto | null => {
    const last = room.messages.at(-1);
    if (last === undefined) return null;
    // 不在这里截断：界面自己用 CSS 截，英文漏翻检查按整段放过 AI 写的内容。
    const text = last.body.replace(/\s+/gu, " ").trim();
    return {
      seq: last.seq,
      authorName: last.author?.displayName ?? "",
      preview: last.body,
      createdAt: last.createdAt,
      authorKind: last.authorKind,
      agent: last.agent === null ? null : { ownerName: last.agent.owner.displayName, deviceName: last.agent.deviceName, kind: last.agent.kind },
      text: last.authorKind === "user" ? last.body : text,
      firstFile: null,
      fileCount: 0,
      ...(last.system === undefined ? {} : { system: last.system }),
    };
  };
  const roomDto = (room: FixtureRoom): RoomDto => ({
    id: room.id,
    projectId: project.id,
    kind: room.kind,
    name: room.name,
    requirement: null,
    // 项目默认房间不带这一项（与拆分前的输出一致）。
    ...(room.kind === "external" ? { externalItem: externalRefOf(room.externalItemId) } : {}),
    lastSeq: lastSeq(room),
    archivedAt: null,
    createdBy: room.createdBy,
    createdAt: room.createdAt,
    memberCount: room.kind === "project_default" ? users.length : room.members.size,
    viewer: viewerOf(room),
    lastMessage: lastMessageOf(room),
  });
  /** 推送里的房间带「中性」视角（同远程服务的 broadcastRoom）。 */
  const broadcastRoom = (room: FixtureRoom): RoomDto => ({
    ...roomDto(room),
    viewer: { joined: room.kind === "project_default", lastReadSeq: 0, unreadCount: 0, mentionCount: 0 },
  });
  const messageDto = (message: StoredMessage): RoomMessageDto => {
    const card = shareCardByMessageId.get(message.id);
    return {
      ...message,
      ...(card === undefined ? {} : { shareCard: shareCardSummaryDto(card) }),
      runs: [...runs.values()].filter((run) => run.triggerMessageId === message.id).map(runDto),
    };
  };
  const pushMessage = (room: FixtureRoom, message: StoredMessage) => {
    room.messages.push(message);
    if (message.threadRootId === null) return;
    const root = room.messages.find((candidate) => candidate.id === message.threadRootId);
    if (root === undefined) return;
    const repliers = [message.author, ...(root.thread?.lastRepliers ?? [])]
      .filter((user): user is UserSummaryDto => user !== null)
      .filter((user, index, list) => list.findIndex((other) => other.id === user.id) === index)
      .slice(0, 3);
    root.thread = { replyCount: (root.thread?.replyCount ?? 0) + 1, lastReplyAt: message.createdAt, lastRepliers: repliers };
  };
  const emitMessage = (message: StoredMessage) =>
    host.emitRoomEvent({ type: "room.message", projectId: project.id, roomId: message.roomId, message: messageDto(message) });

  function listMessages(room: FixtureRoom, url: URL, response: ServerResponse): void {
    const after = queryInteger(url, "after");
    const before = queryInteger(url, "before");
    const limit = queryInteger(url, "limit");
    if (after === null || before === null || limit === null) return validationError(response);
    const rootId = url.searchParams.get("threadRootId");
    const scope = room.messages.filter((message) =>
      rootId === null ? message.threadRootId === null : message.id === rootId || message.threadRootId === rootId,
    );
    json<ListRoomMessagesResponse>(response, 200, messagePage(room, scope, { after, before, limit: Math.min(Math.max(limit ?? 50, 1), 200) }));
  }

  function messagePage(
    room: FixtureRoom,
    scope: readonly StoredMessage[],
    range: { after?: number | undefined; before?: number | undefined; limit: number },
  ): ListRoomMessagesResponse {
    const sorted = scope.toSorted((left, right) => left.seq - right.seq);
    if (range.after !== undefined) {
      const after = range.after;
      const newer = sorted.filter((message) => message.seq > after);
      return {
        items: newer.slice(0, range.limit).map(messageDto),
        hasMoreBefore: sorted.some((message) => message.seq <= after),
        hasMoreAfter: newer.length > range.limit,
        lastSeq: lastSeq(room),
      };
    }
    const before = range.before;
    const older = before === undefined ? sorted : sorted.filter((message) => message.seq < before);
    return { items: older.slice(-range.limit).map(messageDto), hasMoreBefore: older.length > range.limit, hasMoreAfter: false, lastSeq: lastSeq(room) };
  }

  async function sendMessage(room: FixtureRoom, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await requestObject(request);
    if (typeof body["clientId"] !== "string" || body["clientId"] === "" || typeof body["body"] !== "string" || body["body"].trim() === "") {
      return validationError(response);
    }
    // 夹具不存房间文件：带文件的消息不在 gate-c 范围内。
    const fileIds = body["fileIds"];
    if (fileIds !== undefined && (!Array.isArray(fileIds) || fileIds.length > 0)) return validationError(response);
    const threadRootId = body["threadRootId"] ?? null;
    const root = threadRootId === null ? null : room.messages.find((message) => message.id === threadRootId && message.threadRootId === null);
    if (root === undefined) return validationError(response);
    // 网络重试带同一个 clientId：返回已有那条（ADR-0004 合并，不拒绝）。
    const existing = room.messages.find((message) => message.clientId === body["clientId"]);
    if (existing !== undefined) return json<RoomMessageDto>(response, 200, messageDto(existing));
    const mentions = resolveMentions(room.id, body["mentions"]);
    if (mentions === null) return validationError(response);
    const message: StoredMessage = {
      id: fixtureUuid((messageSequence += 1)),
      roomId: room.id,
      seq: lastSeq(room) + 1,
      clientId: body["clientId"],
      authorKind: "user",
      author: me,
      agent: null,
      body: body["body"],
      mentions,
      threadRootId: root === null ? null : root.id,
      files: [],
      thread: null,
      createdAt: now(),
    };
    pushMessage(room, message);
    // 外部讨论里发言即加入；自己发的消息不算未读。
    if (room.kind === "external" && !room.members.has(me.id)) room.members.set(me.id, message.createdAt);
    room.lastReadSeq = message.seq;
    const createdRuns = createRunsForMentions(room, message, mentions);
    json<RoomMessageDto>(response, 201, messageDto(message));
    emitMessage(message);
    for (const run of createdRuns) emitRun(run);
  }

  /** 每个 @Agent / @共享会话建任务：共享开着且在线 = 排队，否则离线（离线不补跑）。 */
  function createRunsForMentions(room: FixtureRoom, message: StoredMessage, mentions: readonly RoomMentionDto[]): FixtureRun[] {
    const created: FixtureRun[] = [];
    for (const mention of mentions) {
      if (mention.kind === "agent") {
        const agent = agents.get(mention.id);
        if (agent === undefined) continue;
        const shared = activeShare(room.id, agent.id) !== null;
        const online = Date.now() - agent.lastSeenAt <= PRESENCE_WINDOW_MS;
        const reasonCode: AgentRunCloudReasonCode | null = shared && online ? null : shared ? "owner_offline" : "not_shared";
        const run: FixtureRun = {
          id: nextId(),
          roomId: room.id,
          agentId: agent.id,
          sessionShareId: null,
          triggerMessageId: message.id,
          threadRootId: message.threadRootId ?? message.id,
          status: reasonCode === null ? "queued" : "offline",
          progress: null,
          progressCode: null,
          progressParams: null,
          contextCode: null,
          contextParams: null,
          summary: null,
          replyMessageId: null,
          reason: reasonCode === null ? null : agentRunReasonFallback(reasonCode, {}),
          reasonCode,
          reasonParams: reasonCode === null ? null : {},
          stopRequested: false,
          createdAt: message.createdAt,
          startedAt: null,
          finishedAt: null,
          events: [],
        };
        runs.set(run.id, run);
        created.push(run);
        continue;
      }
      if (mention.kind === "session") {
        const share = sessionShares.get(mention.id);
        const agent = share === undefined ? undefined : agents.get(share.agentId);
        if (share === undefined || agent === undefined) continue;
        const shared = share.roomId === room.id && sessionShareActive(share) && (share.listed || share.ownerId === me.id);
        const online = Date.now() - agent.lastSeenAt <= PRESENCE_WINDOW_MS;
        const reasonCode: AgentRunCloudReasonCode | null = shared && online ? null : shared ? "owner_offline" : "not_shared";
        const run: FixtureRun = {
          id: nextId(),
          roomId: room.id,
          agentId: agent.id,
          sessionShareId: share.id,
          triggerMessageId: message.id,
          threadRootId: message.threadRootId ?? message.id,
          status: reasonCode === null ? "queued" : "offline",
          progress: null,
          progressCode: null,
          progressParams: null,
          contextCode: null,
          contextParams: null,
          summary: null,
          replyMessageId: null,
          reason: reasonCode === null ? null : agentRunReasonFallback(reasonCode, {}),
          reasonCode,
          reasonParams: reasonCode === null ? null : {},
          stopRequested: false,
          createdAt: message.createdAt,
          startedAt: null,
          finishedAt: null,
          events: [],
        };
        runs.set(run.id, run);
        created.push(run);
      }
    }
    return created;
  }

  /** @ 人、@ Agent（登记过的）、@ 共享会话（属于本房间）与 @ 所有人；对象不存在按参数不合法处理。 */
  function resolveMentions(roomId: string, raw: unknown): RoomMentionDto[] | null {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) return null;
    const seen = new Set<string>();
    const mentions: RoomMentionDto[] = [];
    for (const item of raw as unknown[]) {
      const mention = item as { kind?: unknown; id?: unknown };
      if (mention.kind === "all") {
        if (seen.has("all")) continue;
        seen.add("all");
        mentions.push({ kind: "all", id: null, label: host.mentionAllLabel });
        continue;
      }
      if (mention.kind === "agent") {
        const agent = typeof mention.id === "string" ? agents.get(mention.id) : undefined;
        if (agent === undefined) return null;
        const key = `agent:${agent.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mentions.push({ kind: "agent", id: agent.id, label: agentLabel(agent) });
        continue;
      }
      if (mention.kind === "session") {
        const share = typeof mention.id === "string" ? sessionShares.get(mention.id) : undefined;
        if (share === undefined || share.roomId !== roomId) return null;
        const key = `session:${share.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mentions.push({ kind: "session", id: share.id, label: sessionShareLabel(share) });
        continue;
      }
      const user = mention.kind === "user" ? users.find((candidate) => candidate.id === mention.id) : undefined;
      if (user === undefined) return null;
      const key = `user:${user.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mentions.push({ kind: "user", id: user.id, label: user.displayName });
    }
    return mentions;
  }

  async function handleRoom(request: IncomingMessage, response: ServerResponse, url: URL, room: FixtureRoom, resource: string): Promise<boolean> {
    const route = `${request.method ?? "GET"} ${resource}`;
    if (route === "GET ") {
      json<RoomDto>(response, 200, roomDto(room));
      return true;
    }
    if (route === "GET /members" || route === "POST /members") {
      if (route === "POST /members" && room.kind === "external") {
        const body = await requestObject(request);
        const ids = Array.isArray(body["userIds"]) ? (body["userIds"] as unknown[]) : [me.id];
        for (const id of ids) if (typeof id === "string" && users.some((user) => user.id === id) && !room.members.has(id)) room.members.set(id, now());
      }
      const members = room.kind === "project_default"
        ? users.map((user) => ({ user, joinedAt: null, online: user.id === me.id }))
        : users.filter((user) => room.members.has(user.id)).map((user) => ({ user, joinedAt: room.members.get(user.id) ?? null, online: user.id === me.id }));
      json<ListRoomMembersResponse>(response, 200, { items: members });
      return true;
    }
    if (route === "POST /read") {
      const body = await requestObject(request);
      const upToSeq = body["upToSeq"];
      if (typeof upToSeq !== "number" || !Number.isSafeInteger(upToSeq) || upToSeq < 0) {
        validationError(response);
        return true;
      }
      // 与远程服务一致：只会前进，回退按位置不变处理。
      room.lastReadSeq = Math.max(room.lastReadSeq, Math.min(upToSeq, lastSeq(room)));
      json<RoomViewerStateDto>(response, 200, viewerOf(room));
      return true;
    }
    if (route === "GET /messages") {
      listMessages(room, url, response);
      return true;
    }
    if (route === "POST /messages") {
      await sendMessage(room, request, response);
      return true;
    }
    if (route === "GET /messages/search") {
      const query = url.searchParams.get("q")?.trim().toLowerCase();
      const limit = queryInteger(url, "limit");
      const before = queryInteger(url, "before");
      if (!query || limit === null || before === null) {
        validationError(response);
        return true;
      }
      const matched = room.messages.filter((message) => {
        if (message.body.toLowerCase().includes(query)) return true;
        const card = shareCardByMessageId.get(message.id);
        return (
          card !== undefined &&
          card.retractedAt === null &&
          (card.title.toLowerCase().includes(query) || card.summary.toLowerCase().includes(query))
        );
      });
      json<ListRoomMessagesResponse>(response, 200, messagePage(room, matched, { before, limit: Math.min(limit ?? 20, 50) }));
      return true;
    }
    const singleMessage = /^\/messages\/([^/]+)$/u.exec(resource);
    if ((request.method ?? "GET") === "GET" && singleMessage?.[1]) {
      const messageId = decodeURIComponent(singleMessage[1]);
      const found = room.messages.find((message) => message.id === messageId);
      if (found === undefined) notFound(response);
      else json<RoomMessageDto>(response, 200, messageDto(found));
      return true;
    }
    if (route === "GET /session-shares" && bridgeEnabled) {
      const viewerId = typeof request.headers["x-fixture-user-id"] === "string" ? request.headers["x-fixture-user-id"] : me.id;
      const items = [...sessionShares.values()]
        .filter((share) => share.roomId === room.id && sessionShareActive(share) && (share.listed || share.ownerId === viewerId))
        .map(sessionShareDto);
      json<ListSessionSharesResponse>(response, 200, { items });
      return true;
    }
    if (route === "POST /session-shares" && bridgeEnabled) {
      await openSessionShare(room, request, response);
      return true;
    }
    if (route === "POST /share-cards" && bridgeEnabled) {
      await publishShareCard(room, request, response);
      return true;
    }
    if (route === "GET /shares") {
      json<ListAgentSharesResponse>(response, 200, { items: [...shares.values()].filter((share) => share.roomId === room.id && share.closedAt === null).map(shareDto) });
      return true;
    }
    if (route === "POST /shares" && agentsActive()) {
      const body = await requestObject(request);
      const agent = typeof body["agentId"] === "string" ? agents.get(body["agentId"]) : undefined;
      if (agent === undefined) {
        validationError(response);
        return true;
      }
      // 已经开着就返回那一个（合并，不拒绝）。
      const existing = activeShare(room.id, agent.id);
      const share = existing ?? { id: nextId(), roomId: room.id, agentId: agent.id, startedAt: now(), closedAt: null };
      shares.set(share.id, share);
      json<AgentShareDto>(response, existing === null ? 201 : 200, shareDto(share));
      if (existing === null) host.emitRoomEvent({ type: "room.shares", projectId: project.id, roomId: room.id, share: shareDto(share) });
      return true;
    }
    if (route === "GET /share-requests") {
      json<ListAgentShareRequestsResponse>(response, 200, { items: [] });
      return true;
    }
    if (route === "GET /change-proposals" && enabled) {
      json<ListChangeProposalsResponse>(response, 200, {
        items: [...proposals.values()].filter((proposal) => proposal.roomId === room.id).map(proposalDto),
      });
      return true;
    }
    return false;
  }

  // ---------- Agent、共享与任务 ----------

  const agentLabel = (agent: FixtureAgent) => `${me.displayName}'s ${agentKindName(agent.kind)} · ${agent.deviceName}`;
  const agentSummary = (agent: FixtureAgent): AgentSummaryDto => ({ id: agent.id, kind: agent.kind, owner: me, deviceName: agent.deviceName, label: agentLabel(agent) });
  const activeShare = (roomId: string, agentId: string) =>
    [...shares.values()].find((share) => share.roomId === roomId && share.agentId === agentId && share.closedAt === null) ?? null;
  const agentDto = (agent: FixtureAgent): AgentDto => ({
    ...agentSummary(agent),
    online: Date.now() - agent.lastSeenAt <= PRESENCE_WINDOW_MS,
    lastSeenAt: new Date(agent.lastSeenAt).toISOString(),
    activeShareCount: [...shares.values()].filter((share) => share.agentId === agent.id && share.closedAt === null).length,
  });
  const shareDto = (share: FixtureShare): AgentShareDto => ({
    id: share.id,
    roomId: share.roomId,
    agent: agentDto(agents.get(share.agentId)!),
    startedAt: share.startedAt,
    expiresAt: null,
    closedAt: share.closedAt,
    active: share.closedAt === null,
  });
  const sessionShareActive = (share: FixtureSessionShare) =>
    share.closedAt === null && (share.expiresAt === null || Date.parse(share.expiresAt) > Date.now());
  const sessionShareRef = (shareId: string): SessionShareRefDto | null => {
    const share = sessionShares.get(shareId);
    return share === undefined ? null : { id: share.id, name: share.name };
  };
  const sessionShareLabel = (share: FixtureSessionShare) => {
    const agent = agents.get(share.agentId);
    const kind = agent === undefined ? "codex" : agent.kind;
    return `${me.displayName}'s ${agentKindName(kind)} · ${share.name}`;
  };
  const sessionShareDto = (share: FixtureSessionShare): SessionShareDto => ({
    id: share.id,
    roomId: share.roomId,
    owner: me,
    agent: agentSummary(agents.get(share.agentId)!),
    name: share.name,
    requirement: share.requirement,
    listed: share.listed,
    startedAt: share.startedAt,
    expiresAt: share.expiresAt,
    closedAt: share.closedAt,
    closedReason: share.closedReason,
  });
  const emitSessionShare = (share: FixtureSessionShare) =>
    host.emitRoomEvent({ type: "room.session_shares", projectId: project.id, roomId: share.roomId, sessionShare: sessionShareDto(share) });
  const shareCardSummaryDto = (card: FixtureShareCard): RoomShareCardSummaryDto => ({
    id: card.id,
    kind: card.kind,
    title: card.title,
    sessionLabel: card.sessionLabel,
    agentKind: card.agentKind,
    roundFrom: card.roundFrom,
    roundTo: card.roundTo,
    summary: card.summary,
    publishedBy: card.publishedBy,
    retractedAt: card.retractedAt,
    retractedBy: card.retractedBy,
  });
  const shareCardDto = (card: FixtureShareCard): RoomShareCardDto => ({
    ...shareCardSummaryDto(card),
    roomId: card.roomId,
    messageId: card.messageId,
    sizeBytes: card.sizeBytes,
    publishedAt: card.publishedAt,
    content: card.content,
  });

  async function openSessionShare(room: FixtureRoom, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await requestObject(request);
    const agent = typeof body["agentId"] === "string" ? agents.get(body["agentId"]) : undefined;
    const clientKey = typeof body["clientKey"] === "string" ? body["clientKey"].trim() : "";
    const name = typeof body["name"] === "string" ? body["name"].trim() : "";
    const duration = body["duration"];
    const listed = body["listed"];
    if (
      agent === undefined ||
      clientKey === "" ||
      name === "" ||
      typeof listed !== "boolean" ||
      typeof duration !== "string" ||
      !(AGENT_SHARE_DURATIONS as readonly string[]).includes(duration)
    ) {
      return validationError(response);
    }
    let requirement: SessionShareRequirementRefDto | null = null;
    if (body["requirementId"] !== undefined && body["requirementId"] !== null) {
      if (typeof body["requirementId"] !== "string") return validationError(response);
      const found = host.requirementRef?.(body["requirementId"]) ?? null;
      if (found === null) return validationError(response);
      requirement = found;
    }
    const expiresAt = computeShareExpiry(duration as AgentShareDuration, body["expiresAt"]);
    const existing = [...sessionShares.values()].find((item) => item.ownerId === me.id && item.clientKey === clientKey);
    if (existing !== undefined) {
      const reopened = existing.closedAt !== null;
      existing.roomId = room.id;
      existing.agentId = agent.id;
      existing.name = name;
      existing.requirement = requirement;
      existing.listed = listed;
      existing.expiresAt = expiresAt;
      if (reopened) {
        existing.startedAt = now();
        existing.closedAt = null;
        existing.closedReason = null;
      }
      json<SessionShareDto>(response, 200, sessionShareDto(existing));
      emitSessionShare(existing);
      return;
    }
    const share: FixtureSessionShare = {
      id: nextId(),
      roomId: room.id,
      ownerId: me.id,
      agentId: agent.id,
      clientKey,
      name,
      requirement,
      listed,
      startedAt: now(),
      expiresAt,
      closedAt: null,
      closedReason: null,
    };
    sessionShares.set(share.id, share);
    json<SessionShareDto>(response, 201, sessionShareDto(share));
    emitSessionShare(share);
  }

  async function publishShareCard(room: FixtureRoom, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await requestObject(request);
    const clientId = typeof body["clientId"] === "string" ? body["clientId"].trim() : "";
    const text = typeof body["body"] === "string" ? body["body"] : null;
    const rawCard = body["card"];
    if (clientId === "" || text === null || rawCard === null || typeof rawCard !== "object" || Array.isArray(rawCard)) {
      return validationError(response);
    }
    const cardInput = rawCard as Record<string, unknown>;
    const kind = cardInput["kind"];
    const title = typeof cardInput["title"] === "string" ? cardInput["title"].trim() : "";
    const sessionLabel = typeof cardInput["sessionLabel"] === "string" ? cardInput["sessionLabel"].trim() : "";
    const agentKind = typeof cardInput["agentKind"] === "string" ? cardInput["agentKind"].trim() : "";
    const roundFrom = cardInput["roundFrom"];
    const roundTo = cardInput["roundTo"];
    const content = cardInput["content"];
    if (
      typeof kind !== "string" ||
      !(ROOM_SHARE_CARD_KINDS as readonly string[]).includes(kind) ||
      sessionLabel === "" ||
      agentKind === "" ||
      typeof roundFrom !== "number" ||
      typeof roundTo !== "number" ||
      roundTo < roundFrom ||
      content === null ||
      typeof content !== "object" ||
      Array.isArray(content)
    ) {
      return validationError(response);
    }
    const existing = room.messages.find((message) => message.clientId === clientId);
    if (existing !== undefined) {
      const existingCard = shareCardByMessageId.get(existing.id);
      if (existingCard === undefined) return validationError(response);
      return json<PublishRoomShareCardResponse>(response, 200, {
        message: messageDto(existing),
        card: shareCardDto(existingCard),
      });
    }
    const threadRootId = body["threadRootId"] ?? null;
    const root = threadRootId === null ? null : room.messages.find((message) => message.id === threadRootId && message.threadRootId === null);
    if (root === undefined) return validationError(response);
    const mentions = resolveMentions(room.id, body["mentions"]);
    if (mentions === null) return validationError(response);

    const createdAt = now();
    const message: StoredMessage = {
      id: fixtureUuid((messageSequence += 1)),
      roomId: room.id,
      seq: lastSeq(room) + 1,
      clientId,
      authorKind: "user",
      author: me,
      agent: null,
      body: text,
      mentions,
      threadRootId: root === null ? null : root.id,
      files: [],
      thread: null,
      createdAt,
    };
    const typedKind = kind as RoomShareCardKind;
    const typedContent = content as RoomShareCardContent;
    const card: FixtureShareCard = {
      id: nextId(),
      roomId: room.id,
      messageId: message.id,
      kind: typedKind,
      title: title === "" ? typedKind : title,
      sessionLabel,
      agentKind,
      roundFrom,
      roundTo,
      summary: summarizeShareCard(typedKind, typedContent),
      sizeBytes: Buffer.byteLength(JSON.stringify(typedContent), "utf8"),
      content: typedContent,
      publishedBy: me,
      publishedAt: createdAt,
      retractedAt: null,
      retractedBy: null,
    };
    shareCards.set(card.id, card);
    shareCardByMessageId.set(message.id, card);
    pushMessage(room, message);
    if (room.kind === "external" && !room.members.has(me.id)) room.members.set(me.id, createdAt);
    room.lastReadSeq = message.seq;
    const createdRuns = createRunsForMentions(room, message, mentions);
    json<PublishRoomShareCardResponse>(response, 201, {
      message: messageDto(message),
      card: shareCardDto(card),
    });
    emitMessage(message);
    for (const run of createdRuns) emitRun(run);
  }

  const queuePositionOf = (run: FixtureRun) =>
    [...runs.values()].filter(
      (other) =>
        (run.sessionShareId !== null ? other.sessionShareId === run.sessionShareId : other.agentId === run.agentId && other.sessionShareId === null) &&
        other.status === "queued" &&
        other.createdAt < run.createdAt,
    ).length;
  function runDto(run: FixtureRun): AgentRunSummaryDto {
    return {
      id: run.id,
      roomId: run.roomId,
      agent: agentSummary(agents.get(run.agentId)!),
      sessionShare: run.sessionShareId === null ? null : sessionShareRef(run.sessionShareId),
      triggerMessageId: run.triggerMessageId,
      threadRootId: run.threadRootId,
      triggeredBy: me,
      status: run.status,
      queuePosition: run.status === "queued" ? queuePositionOf(run) : null,
      progress: run.progress,
      progressCode: run.progressCode,
      progressParams: run.progressParams,
      contextCode: run.contextCode,
      contextParams: run.contextParams,
      summary: run.summary,
      replyMessageId: run.replyMessageId,
      reason: run.reason,
      reasonCode: run.reasonCode,
      reasonParams: run.reasonParams,
      stopRequested: run.stopRequested,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    };
  }
  const emitRun = (run: FixtureRun) => host.emitRoomEvent({ type: "room.run", projectId: project.id, roomId: run.roomId, run: runDto(run) });
  /** 读取说明（外部讨论，K21）：带了就整体替换，没带不改。 */
  const recordContext = (run: FixtureRun, body: Record<string, unknown>) => {
    if (typeof body["contextCode"] !== "string") return;
    run.contextCode = body["contextCode"];
    run.contextParams = textParams(body["contextParams"]);
  };

  async function handleAgents(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const method = request.method ?? "GET";
    if (method === "GET" && url.pathname === "/v2/agents") {
      // 外部看板与讨论会话互通都关着时没有登记的 Agent（与拆分前一样，登记 / 心跳落到 404）。
      json<ListAgentsResponse>(response, 200, { items: agentsActive() ? [...agents.values()].map(agentDto) : [] });
      return true;
    }
    if (!agentsActive()) return false;
    if (method === "POST" && url.pathname === "/v2/agents") {
      const body = await requestObject(request);
      if (typeof body["deviceKey"] !== "string" || typeof body["deviceName"] !== "string") {
        validationError(response);
        return true;
      }
      const kind = typeof body["kind"] === "string" ? body["kind"] : "codex";
      // 同一所有者 + 设备 + 种类重复登记合并成同一个 Agent。
      const existing = [...agents.values()].find((agent) => agent.deviceKey === body["deviceKey"] && agent.kind === kind);
      const agent = existing ?? { id: nextId(), kind, deviceKey: body["deviceKey"], deviceName: body["deviceName"], lastSeenAt: Date.now() };
      agent.lastSeenAt = Date.now();
      agents.set(agent.id, agent);
      json<AgentDto>(response, existing === undefined ? 201 : 200, agentDto(agent));
      host.emitRoomEvent({ type: "agent.presence", projectId: null, roomId: null, agent: agentDto(agent) });
      return true;
    }
    const heartbeat = /^\/v2\/agents\/([^/]+)\/heartbeat$/u.exec(url.pathname);
    if (method === "POST" && heartbeat?.[1]) {
      const agent = agents.get(decodeURIComponent(heartbeat[1]));
      if (agent === undefined) {
        notFound(response);
        return true;
      }
      agent.lastSeenAt = Date.now();
      json<AgentDto>(response, 200, agentDto(agent));
      return true;
    }
    const close = /^\/v2\/agent-shares\/([^/]+)\/close$/u.exec(url.pathname);
    if (method === "POST" && close?.[1]) {
      const share = shares.get(decodeURIComponent(close[1]));
      if (share === undefined) {
        notFound(response);
        return true;
      }
      share.closedAt ??= now();
      json<AgentShareDto>(response, 200, shareDto(share));
      host.emitRoomEvent({ type: "room.shares", projectId: project.id, roomId: share.roomId, share: shareDto(share) });
      return true;
    }
    if (method === "GET" && url.pathname === "/v2/agent-runs") {
      const agentId = url.searchParams.get("agentId");
      const status = url.searchParams.get("status");
      json<ListAgentRunsResponse>(response, 200, {
        items: [...runs.values()]
          .filter((run) => (agentId === null || run.agentId === agentId) && (status === null || run.status === status))
          .map(runDto),
      });
      return true;
    }
    const runMatch = /^\/v2\/agent-runs\/([^/]+)(?:\/([a-z-]+))?$/u.exec(url.pathname);
    if (runMatch?.[1]) {
      const run = runs.get(decodeURIComponent(runMatch[1]));
      if (run === undefined) {
        notFound(response);
        return true;
      }
      await handleRun(request, response, run, `${method} ${runMatch[2] ?? ""}`);
      return true;
    }
    return false;
  }

  /** 任务回写：状态迁移都是「条件满足才改，不满足原样返回」（ADR-0004 合并，不报冲突）。 */
  async function handleRun(request: IncomingMessage, response: ServerResponse, run: FixtureRun, route: string): Promise<void> {
    switch (route) {
      case "GET ":
        return json<AgentRunDetailDto>(response, 200, { ...runDto(run), events: run.events });
      case "POST start": {
        let started = false;
        if (run.status === "queued") {
          const shareOpen =
            run.sessionShareId !== null
              ? (() => {
                  const share = sessionShares.get(run.sessionShareId);
                  return share !== undefined && share.roomId === run.roomId && sessionShareActive(share);
                })()
              : activeShare(run.roomId, run.agentId) !== null;
          if (!shareOpen) {
            setReason(run, "stopped", "share_closed");
          } else {
            run.status = "running";
            run.startedAt = now();
            started = true;
          }
          emitRun(run);
        }
        return json<StartAgentRunResponse>(response, 200, { run: runDto(run), started });
      }
      case "POST progress": {
        const body = await requestObject(request);
        if (run.status === "running") {
          run.progress = typeof body["progress"] === "string" ? body["progress"] : run.progress;
          run.progressCode = typeof body["progressCode"] === "string" ? body["progressCode"] : null;
          run.progressParams = run.progressCode === null ? null : textParams(body["progressParams"]);
          if (Array.isArray(body["events"])) run.events = body["events"] as unknown[];
          recordContext(run, body);
          emitRun(run);
        }
        return json<AgentRunSummaryDto>(response, 200, runDto(run));
      }
      case "POST complete": {
        const body = await requestObject(request);
        if (run.status !== "completed") {
          const room = rooms.get(run.roomId)!;
          const agent = agents.get(run.agentId)!;
          const reply: StoredMessage = {
            id: fixtureUuid((messageSequence += 1)),
            roomId: room.id,
            seq: lastSeq(room) + 1,
            clientId: null,
            authorKind: "agent",
            author: me,
            agent: agentSummary(agent),
            ...(run.sessionShareId === null ? {} : { sessionShare: sessionShareRef(run.sessionShareId) }),
            body: typeof body["replyBody"] === "string" ? body["replyBody"] : "",
            mentions: [],
            threadRootId: run.threadRootId,
            files: [],
            thread: null,
            createdAt: now(),
          };
          pushMessage(room, reply);
          run.status = "completed";
          run.summary = typeof body["summary"] === "string" ? body["summary"] : null;
          run.replyMessageId = reply.id;
          run.finishedAt = reply.createdAt;
          if (Array.isArray(body["events"])) run.events = body["events"] as unknown[];
          recordContext(run, body);
          emitMessage(reply);
          emitRun(run);
        }
        return json<AgentRunSummaryDto>(response, 200, runDto(run));
      }
      case "POST finish": {
        const body = await requestObject(request);
        if (run.status !== "completed" && (body["status"] === "failed" || body["status"] === "stopped")) {
          run.status = body["status"];
          run.reason = typeof body["reason"] === "string" ? body["reason"] : null;
          run.reasonCode = typeof body["reasonCode"] === "string" ? body["reasonCode"] : null;
          run.reasonParams = run.reasonCode === null ? null : textParams(body["reasonParams"]);
          run.finishedAt = now();
          if (Array.isArray(body["events"])) run.events = body["events"] as unknown[];
          recordContext(run, body);
          emitRun(run);
        }
        return json<AgentRunSummaryDto>(response, 200, runDto(run));
      }
      case "POST stop": {
        if (run.status === "queued") setReason(run, "stopped", "stopped_by_requester");
        else if (run.status === "running") run.stopRequested = true;
        emitRun(run);
        return json<AgentRunSummaryDto>(response, 200, runDto(run));
      }
      case "POST retry": {
        if (run.status === "failed" || run.status === "stopped" || run.status === "offline") {
          Object.assign(run, { status: "queued", reason: null, reasonCode: null, reasonParams: null, stopRequested: false, startedAt: null, finishedAt: null });
          emitRun(run);
        }
        return json<AgentRunSummaryDto>(response, 200, runDto(run));
      }
      case "POST change-proposals":
        return createProposal(request, response, run);
      default:
        return notFound(response);
    }
  }

  function setReason(run: FixtureRun, status: AgentRunStatus, code: AgentRunCloudReasonCode): void {
    run.status = status;
    run.reason = agentRunReasonFallback(code, {});
    run.reasonCode = code;
    run.reasonParams = {};
    run.finishedAt = now();
  }

  // ---------- 改动提案 ----------

  function proposalDto(proposal: FixtureProposal): ChangeProposalDto {
    return {
      id: proposal.id,
      roomId: proposal.roomId,
      runId: proposal.runId,
      replyMessageId: runs.get(proposal.runId)?.replyMessageId ?? null,
      externalItemId: proposal.externalItemId,
      agent: agentSummary(agents.get(proposal.agentId)!),
      operation: proposal.operation,
      recordId: proposal.recordId,
      title: proposal.title,
      fields: proposal.fields,
      validated: proposal.validated,
      createdAt: proposal.createdAt,
      status: changeProposalStatus(proposal.decisions),
      decisions: proposal.decisions,
    };
  }

  const emitProposal = (proposal: FixtureProposal) => {
    host.emitRoomEvent({ type: "room.change_proposal", projectId: project.id, roomId: proposal.roomId, proposal: proposalDto(proposal) });
    host.emitRequirementsEvent({ type: "external_item.changed", externalItemId: proposal.externalItemId, what: "proposals" });
  };

  /** 讨论里的 Agent 提出提案（所有者本机调用）：只收外部讨论里的任务；结构不对才报参数错（输入校验）。 */
  async function createProposal(request: IncomingMessage, response: ServerResponse, run: FixtureRun): Promise<void> {
    const body = await requestObject(request);
    const room = rooms.get(run.roomId);
    if (room === undefined || room.kind !== "external" || room.externalItemId === null) return validationError(response);
    const operation = body["operation"];
    if (typeof operation !== "string" || !(CHANGE_PROPOSAL_OPERATIONS as readonly string[]).includes(operation)) return validationError(response);
    const recordId = operation === "create" ? null : typeof body["recordId"] === "string" && body["recordId"] !== "" ? body["recordId"] : null;
    if (operation !== "create" && recordId === null) return validationError(response);
    const rawFields = Array.isArray(body["fields"]) ? (body["fields"] as unknown[]) : [];
    const fields = operation === "delete" ? [] : rawFields.map(cleanField);
    if (fields.some((field) => field === null) || (operation !== "delete" && fields.length === 0)) return validationError(response);
    const checked = fields as ChangeProposalFieldDto[];
    if (new Set(checked.map((field) => field.name)).size !== checked.length) return validationError(response);
    const proposal: FixtureProposal = {
      id: nextId(),
      roomId: room.id,
      runId: run.id,
      externalItemId: room.externalItemId,
      agentId: run.agentId,
      operation: operation as ChangeProposalOperation,
      recordId,
      title: typeof body["title"] === "string" ? body["title"].replace(/\s+/gu, " ").trim() : "",
      fields: checked,
      validated: body["validated"] === true,
      createdAt: now(),
      decisions: [],
    };
    proposals.set(proposal.id, proposal);
    const agent = agents.get(run.agentId)!;
    recordActivity(proposal.externalItemId, "change_proposal.created", "change_proposal", proposal.id, {
      proposal: proposalActivity(proposal, { agent: { kind: agent.kind, ownerName: me.displayName, deviceName: agent.deviceName }, validated: proposal.validated }),
    });
    json<ChangeProposalDto>(response, 201, proposalDto(proposal));
    emitProposal(proposal);
  }

  /** 追加一条决定（K7）：从不按当前状态拒绝；确认写入在提案所在的话题里发系统消息。 */
  async function decide(request: IncomingMessage, response: ServerResponse, proposal: FixtureProposal): Promise<void> {
    const body = await requestObject(request);
    const decision = body["decision"];
    if (typeof decision !== "string" || !(CHANGE_PROPOSAL_DECISIONS as readonly string[]).includes(decision)) return validationError(response);
    const larkUser = externalUser(body["larkUser"]);
    const result = proposalResult(body["result"]);
    const entry: ChangeProposalDecisionDto = {
      id: nextId(),
      proposalId: proposal.id,
      decision: decision as ChangeProposalDecision,
      decidedBy: me,
      larkUser,
      result,
      createdAt: now(),
    };
    proposal.decisions.push(entry);
    recordActivity(proposal.externalItemId, `change_proposal.${entry.decision}`, "change_proposal", proposal.id, {
      proposal: proposalActivity(proposal, { larkUser, code: result?.code ?? null, message: result?.message ?? null }),
    });
    let system: StoredMessage | null = null;
    if (entry.decision === "applied") {
      const room = rooms.get(proposal.roomId)!;
      const content: RoomMessageSystemContent = {
        kind: "change_proposal_applied",
        params: {
          proposalId: proposal.id,
          actorName: me.displayName,
          larkUserName: larkUser?.name ?? "",
          operation: proposal.operation,
          fields: proposal.operation === "delete" ? [] : proposal.fields.map((field) => field.name),
        },
      };
      system = {
        id: fixtureUuid((messageSequence += 1)),
        roomId: room.id,
        seq: lastSeq(room) + 1,
        clientId: null,
        authorKind: "system",
        author: me,
        agent: null,
        body: changeProposalAppliedFallback(content.params),
        mentions: [],
        threadRootId: runs.get(proposal.runId)?.threadRootId ?? null,
        files: [],
        thread: null,
        system: content,
        createdAt: entry.createdAt,
      };
      pushMessage(room, system);
    }
    json<ChangeProposalDto>(response, 200, proposalDto(proposal));
    if (system !== null) emitMessage(system);
    emitProposal(proposal);
  }

  function proposalActivity(
    proposal: FixtureProposal,
    extra: Partial<Pick<ChangeProposalActivityDto, "agent" | "larkUser" | "code" | "message" | "validated">>,
  ): ChangeProposalActivityDto {
    return {
      proposalId: proposal.id,
      roomId: proposal.roomId,
      operation: proposal.operation,
      title: proposal.title,
      fields: proposal.fields.map((field) => field.name),
      agent: extra.agent ?? null,
      larkUser: extra.larkUser ?? null,
      code: extra.code ?? null,
      message: extra.message ?? null,
      validated: extra.validated ?? null,
    };
  }

  // ---------- 外部看板与外部条目 ----------

  const itemChanged = (itemId: string, what: ExternalItemChangedPart) =>
    host.emitRequirementsEvent({ type: "external_item.changed", externalItemId: itemId, what });

  function recordActivity(
    externalItemId: string,
    action: ExternalItemActivityAction,
    resourceType: "external_item" | "change_proposal",
    resourceId: string,
    detail: { write?: ExternalWriteRecordDto; proposal?: ChangeProposalActivityDto },
  ): ExternalItemActivityEntryDto {
    const entry: ExternalItemActivityEntryDto = {
      id: nextId(),
      externalItemId,
      actor: me,
      action,
      resourceType,
      resourceId,
      createdAt: now(),
      write: detail.write ?? null,
      ...(detail.proposal === undefined ? {} : { proposal: detail.proposal }),
    };
    activity.push(entry);
    return entry;
  }

  function itemDto(item: ExternalItemDto, counts: boolean): ExternalItemDto {
    if (!counts) return { ...item };
    const itemRooms = [...rooms.values()].filter((room) => room.externalItemId === item.id);
    return {
      ...item,
      roomCount: itemRooms.length,
      unreadCount: itemRooms.filter((room) => isMember(room, me.id)).reduce((sum, room) => sum + viewerOf(room).unreadCount, 0),
    };
  }

  async function handleExternal(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const method = request.method ?? "GET";
    const projectPath = `/v2/projects/${project.id}`;
    if (url.pathname === `${projectPath}/external-board`) {
      if (method === "GET") {
        json<GetProjectExternalBoardResponse>(response, 200, { board, knownTables: [...knownTables] });
        return true;
      }
      if (method === "PUT") {
        const next = boardFrom(await requestObject(request));
        if (next === null) {
          validationError(response);
          return true;
        }
        const at = now();
        board = {
          id: board?.id ?? nextId(),
          projectId: project.id,
          ...next,
          createdBy: board?.createdBy ?? me,
          updatedBy: me,
          createdAt: board?.createdAt ?? at,
          updatedAt: at,
        };
        if (!knownTables.some((table) => table.baseToken === next.baseToken && table.tableId === next.tableId)) {
          knownTables.push({ baseToken: next.baseToken, tableId: next.tableId });
        }
        json<ProjectExternalBoardDto>(response, 200, board);
        host.emitRequirementsEvent({ type: "external_board.changed" });
        return true;
      }
      if (method === "DELETE") {
        const disconnected = board !== null;
        board = null;
        json<DisconnectProjectExternalBoardResponse>(response, 200, { disconnected });
        if (disconnected) host.emitRequirementsEvent({ type: "external_board.changed" });
        return true;
      }
    }
    if (url.pathname === `${projectPath}/external-items`) {
      if (method === "GET") {
        const baseToken = url.searchParams.get("baseToken");
        const tableId = url.searchParams.get("tableId");
        const counts = url.searchParams.get("counts") === "1";
        json<ListExternalItemsResponse>(response, 200, {
          items: [...items.values()]
            .filter((item) => (baseToken === null || item.baseToken === baseToken) && (tableId === null || item.tableId === tableId))
            .toSorted((left, right) => left.number - right.number)
            .map((item) => itemDto(item, counts)),
        });
        return true;
      }
      if (method === "POST") {
        await ensureItem(request, response);
        return true;
      }
    }
    if (url.pathname === `${projectPath}/rooms`) {
      if (method !== "GET") return false;
      // 缺省只给项目讨论与需求讨论（与外部看板之前一致）；新客户端传 all 一并拿外部讨论。
      const targets = url.searchParams.get("targets") ?? "requirement";
      const withExternal = targets === "all" || targets === "external";
      json<ListRoomsResponse>(response, 200, {
        items: [...rooms.values()].filter((room) => room.kind !== "external" || withExternal).map(roomDto),
      });
      return true;
    }
    const itemMatch = /^\/v2\/external-items\/([^/]+)(?:\/([a-z-]+))?$/u.exec(url.pathname);
    if (itemMatch?.[1]) {
      const item = items.get(decodeURIComponent(itemMatch[1]));
      if (item === undefined) {
        notFound(response);
        return true;
      }
      await handleItem(request, response, url, item, `${method} ${itemMatch[2] ?? ""}`);
      return true;
    }
    const proposalMatch = /^\/v2\/change-proposals\/([^/]+)(\/decisions)?$/u.exec(url.pathname);
    if (proposalMatch?.[1]) {
      const proposal = proposals.get(decodeURIComponent(proposalMatch[1]));
      if (proposal === undefined) notFound(response);
      else if (method === "GET" && proposalMatch[2] === undefined) json<ChangeProposalDto>(response, 200, proposalDto(proposal));
      else if (method === "POST" && proposalMatch[2] === "/decisions") await decide(request, response, proposal);
      else notFound(response);
      return true;
    }
    return false;
  }

  /** 建立或合并外部条目（R6）：同一行再建立返回已有的那一个（200），新建取下一个短代号（201）。标题为空串不覆盖快照。 */
  async function ensureItem(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await requestObject(request);
    const fields = ["baseToken", "tableId", "recordId", "url", "title"] as const;
    if (body["source"] !== "lark" || !isSite(body["site"]) || fields.some((key) => typeof body[key] !== "string")) return validationError(response);
    const value = (key: (typeof fields)[number]) => body[key] as string;
    const title = value("title").replace(/\s+/gu, " ").trim();
    const existing = [...items.values()].find(
      (item) => item.baseToken === value("baseToken") && item.tableId === value("tableId") && item.recordId === value("recordId"),
    );
    if (existing !== undefined) {
      const changed = title !== "" && title !== existing.titleSnapshot;
      if (changed) Object.assign(existing, { titleSnapshot: title, updatedAt: now() });
      json<ExternalItemDto>(response, 200, itemDto(existing, false));
      if (changed) itemChanged(existing.id, "item");
      return;
    }
    const at = now();
    const item: ExternalItemDto = {
      id: nextId(),
      projectId: project.id,
      source: "lark",
      site: body["site"],
      baseToken: value("baseToken"),
      tableId: value("tableId"),
      recordId: value("recordId"),
      url: value("url"),
      titleSnapshot: title,
      number: nextItemNumber,
      createdBy: me,
      createdAt: at,
      updatedAt: at,
    };
    nextItemNumber += 1;
    items.set(item.id, item);
    recordActivity(item.id, "external_item.created", "external_item", item.id, {});
    json<ExternalItemDto>(response, 201, itemDto(item, false));
    itemChanged(item.id, "item");
  }

  async function handleItem(request: IncomingMessage, response: ServerResponse, url: URL, item: ExternalItemDto, route: string): Promise<void> {
    switch (route) {
      case "GET ":
        return json<ExternalItemDto>(response, 200, itemDto(item, false));
      case "PATCH ": {
        const body = await requestObject(request);
        if (typeof body["title"] !== "string") return validationError(response);
        const title = body["title"].replace(/\s+/gu, " ").trim();
        const changed = title !== item.titleSnapshot;
        if (changed) Object.assign(item, { titleSnapshot: title, updatedAt: now() });
        json<ExternalItemDto>(response, 200, itemDto(item, false));
        if (changed) itemChanged(item.id, "item");
        return;
      }
      case "GET activity": {
        // 最新在前；夹具条目少，一页返回。
        const cursor = url.searchParams.get("cursor");
        json<ListExternalItemActivityResponse>(response, 200, {
          items: cursor === null ? activity.filter((entry) => entry.externalItemId === item.id).toReversed() : [],
          nextCursor: null,
        });
        return;
      }
      case "POST writes": {
        const body = await requestObject(request);
        const write = writeRecordFrom(body);
        if (write === null) return validationError(response);
        const entry = recordActivity(item.id, "external_item.written", "external_item", item.id, { write });
        json<ExternalItemActivityEntryDto>(response, 201, entry);
        itemChanged(item.id, "activity");
        return;
      }
      case "GET rooms":
        return json<ListRoomsResponse>(response, 200, { items: [...rooms.values()].filter((room) => room.externalItemId === item.id).map(roomDto) });
      case "POST rooms": {
        const body = await requestObject(request);
        const name = typeof body["name"] === "string" && body["name"].trim() !== "" ? body["name"].trim() : `${item.titleSnapshot === "" ? `LK-${String(item.number)}` : item.titleSnapshot} room`;
        const memberIds = Array.isArray(body["memberIds"]) ? (body["memberIds"] as unknown[]).filter((id): id is string => typeof id === "string") : [];
        const at = now();
        // 初始成员 = 创建人 + memberIds（Lark 的负责人对不上 SuDuo 账号，不自动拉人）。
        const members = new Map<string, string>([[me.id, at]]);
        for (const id of memberIds) if (users.some((user) => user.id === id)) members.set(id, at);
        const room: FixtureRoom = {
          id: nextId(),
          kind: "external",
          name,
          externalItemId: item.id,
          createdBy: me,
          createdAt: at,
          members,
          messages: [],
          lastReadSeq: 0,
        };
        rooms.set(room.id, room);
        json<RoomDto>(response, 201, roomDto(room));
        host.emitRoomEvent({ type: "room.changed", projectId: project.id, roomId: room.id, room: broadcastRoom(room) });
        itemChanged(item.id, "rooms");
        return;
      }
      case "GET shared-items":
      case "GET ai-activity":
        // 夹具不声明 ai_collab_v1：界面不取这两项；万一取了也给空列表。
        return json(response, 200, { items: [] });
      default:
        return notFound(response);
    }
  }

  async function handleBridgeResources(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!bridgeEnabled) return false;
    const method = request.method ?? "GET";
    const sessionShareMatch = /^\/v2\/session-shares\/([^/]+)(\/close)?$/u.exec(url.pathname);
    if (sessionShareMatch?.[1]) {
      const share = sessionShares.get(decodeURIComponent(sessionShareMatch[1]));
      if (share === undefined || share.ownerId !== me.id) {
        notFound(response);
        return true;
      }
      if (method === "PATCH" && sessionShareMatch[2] === undefined) {
        const body = await requestObject(request);
        if (body["name"] !== undefined) {
          if (typeof body["name"] !== "string" || body["name"].trim() === "") {
            validationError(response);
            return true;
          }
          share.name = body["name"].trim();
        }
        if (body["duration"] !== undefined) {
          if (typeof body["duration"] !== "string" || !(AGENT_SHARE_DURATIONS as readonly string[]).includes(body["duration"])) {
            validationError(response);
            return true;
          }
          share.expiresAt = computeShareExpiry(body["duration"] as AgentShareDuration, body["expiresAt"]);
        }
        if (body["listed"] !== undefined) {
          if (typeof body["listed"] !== "boolean") {
            validationError(response);
            return true;
          }
          share.listed = body["listed"];
        }
        json<SessionShareDto>(response, 200, sessionShareDto(share));
        emitSessionShare(share);
        return true;
      }
      if (method === "POST" && sessionShareMatch[2] === "/close") {
        const body = await requestObject(request);
        const reason = body["reason"] === "session_gone" ? "session_gone" : "closed";
        if (share.closedAt === null) {
          share.closedAt = now();
          share.closedReason = reason;
          const stoppedRuns: FixtureRun[] = [];
          for (const run of runs.values()) {
            if (run.sessionShareId !== share.id) continue;
            if (run.status === "queued") {
              setReason(run, "stopped", "share_closed");
              stoppedRuns.push(run);
            } else if (run.status === "running") {
              run.stopRequested = true;
              stoppedRuns.push(run);
            }
          }
          json<SessionShareDto>(response, 200, sessionShareDto(share));
          emitSessionShare(share);
          for (const run of stoppedRuns) emitRun(run);
          return true;
        }
        json<SessionShareDto>(response, 200, sessionShareDto(share));
        return true;
      }
      notFound(response);
      return true;
    }

    const cardMatch = /^\/v2\/room-share-cards\/([^/]+)(\/retract)?$/u.exec(url.pathname);
    if (cardMatch?.[1]) {
      const card = shareCards.get(decodeURIComponent(cardMatch[1]));
      if (card === undefined) {
        notFound(response);
        return true;
      }
      if (method === "GET" && cardMatch[2] === undefined) {
        json<RoomShareCardDto>(response, 200, shareCardDto(card));
        return true;
      }
      if (method === "POST" && cardMatch[2] === "/retract") {
        const changed = card.retractedAt === null;
        if (changed) {
          card.retractedAt = now();
          card.retractedBy = me;
          card.content = null;
          card.summary = "";
        }
        json<RoomShareCardDto>(response, 200, shareCardDto(card));
        if (changed) {
          const room = rooms.get(card.roomId);
          const message = room?.messages.find((item) => item.id === card.messageId);
          if (message !== undefined) emitMessage(message);
        }
        return true;
      }
      notFound(response);
      return true;
    }
    return false;
  }

  return {
    async handle(request, response, url) {
      const roomMatch = /^\/v2\/rooms\/([^/]+)(\/.*)?$/u.exec(url.pathname);
      if (roomMatch?.[1]) {
        const room = rooms.get(decodeURIComponent(roomMatch[1]));
        if (room === undefined || (room.kind === "external" && !enabled)) {
          notFound(response);
          return true;
        }
        if (!(await handleRoom(request, response, url, room, roomMatch[2] ?? ""))) notFound(response);
        return true;
      }
      if (await handleBridgeResources(request, response, url)) return true;
      if (await handleAgents(request, response, url)) return true;
      if (url.pathname === `/v2/projects/${project.id}/rooms` && !enabled && request.method === "GET") {
        json<ListRoomsResponse>(response, 200, { items: [...rooms.values()].filter((room) => room.kind !== "external").map(roomDto) });
        return true;
      }
      if (!enabled) return false;
      return handleExternal(request, response, url);
    },
    externalBoardEnabled: () => enabled,
    enableExternalBoard() {
      enabled = true;
    },
    roomSessionBridgeEnabled: () => bridgeEnabled,
    enableRoomSessionBridge() {
      bridgeEnabled = true;
    },
    disableRoomSessionBridge() {
      bridgeEnabled = false;
    },
    projectRoomMessageBodies: () =>
      rooms.get(host.projectRoom.id)!.messages.toSorted((left, right) => left.seq - right.seq).map((message) => message.body),
    externalBoard: () => board,
    externalItems: () => [...items.values()].map((item) => ({ ...item })),
    changeProposals: () => [...proposals.values()].map(proposalDto),
    agents: () => [...agents.values()].map(agentDto),
    agentRuns: () => [...runs.values()].map(runDto),
    sessionShares: () => [...sessionShares.values()].map(sessionShareDto),
    shareCards: () => [...shareCards.values()].map(shareCardDto),
    externalRoomMessages: () =>
      [...rooms.values()].filter((room) => room.kind === "external").flatMap((room) => room.messages.map(messageDto)),
  };
}

function computeShareExpiry(duration: AgentShareDuration, rawExpiresAt: unknown): string | null {
  if (duration === "until_closed") return null;
  if (duration === "two_hours") return new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  if (typeof rawExpiresAt === "string") {
    const parsed = Date.parse(rawExpiresAt);
    if (Number.isFinite(parsed) && parsed > Date.now() && parsed <= Date.now() + 24 * 60 * 60 * 1000) {
      return new Date(parsed).toISOString();
    }
  }
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  return end.toISOString();
}

function summarizeShareCard(kind: RoomShareCardKind, content: RoomShareCardContent): string {
  const compact = (value: string) => value.replace(/\s+/gu, " ").trim();
  const clip = (value: string, max: number) => {
    const chars = Array.from(value);
    return chars.length <= max ? value : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
  };
  if (kind === "excerpt") {
    const excerpt = content as RoomShareCardExcerptContent;
    return clip(compact(typeof excerpt.text === "string" ? excerpt.text : ""), ROOM_SHARE_CARD_SUMMARY_MAX);
  }
  const first = (content as RoomShareCardRoundsContent).rounds?.[0];
  if (first === undefined) return "";
  const question = compact(first.userText ?? "");
  const answer = compact(first.answer ?? "");
  if (question === "" && answer === "") return "";
  if (answer === "") return clip(question, ROOM_SHARE_CARD_SUMMARY_MAX);
  if (question === "") return clip(answer, ROOM_SHARE_CARD_SUMMARY_MAX);
  return clip(`${question}\n${answer}`, ROOM_SHARE_CARD_SUMMARY_MAX);
}

function isSite(value: unknown): value is ExternalSite {
  return typeof value === "string" && (EXTERNAL_SITES as readonly string[]).includes(value);
}

function textParams(value: unknown): AgentRunTextParams | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number"),
  );
}

/** 看板配置的请求体（只挡结构不对的）。 */
function boardFrom(body: Record<string, unknown>): Omit<ProjectExternalBoardDto, "id" | "projectId" | "createdBy" | "updatedBy" | "createdAt" | "updatedAt"> | null {
  const strings = ["baseToken", "tableId", "url", "tableName"] as const;
  if (body["source"] !== "lark" || !isSite(body["site"]) || strings.some((key) => typeof body[key] !== "string" || (body[key] as string).trim() === "")) return null;
  const viewId = body["viewId"] ?? null;
  if (viewId !== null && typeof viewId !== "string") return null;
  const mapping = body["fieldMapping"];
  if (mapping === null || typeof mapping !== "object" || Array.isArray(mapping)) return null;
  const raw = mapping as Record<string, unknown>;
  const list = (key: string) => (Array.isArray(raw[key]) ? (raw[key] as unknown[]).filter((id): id is string => typeof id === "string") : null);
  const optional = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : null);
  if (typeof raw["title"] !== "string" || typeof raw["column"] !== "string") return null;
  const tags = list("tags");
  const links = list("links");
  const sections = list("sections");
  if (tags === null || links === null || sections === null) return null;
  const fieldMapping: ExternalFieldMapping = {
    title: raw["title"],
    column: raw["column"],
    priority: optional("priority"),
    assignee: optional("assignee"),
    tags,
    links,
    sections,
  };
  return {
    source: "lark",
    site: body["site"],
    baseToken: body["baseToken"] as string,
    tableId: body["tableId"] as string,
    viewId,
    url: (body["url"] as string).trim(),
    tableName: (body["tableName"] as string).trim(),
    fieldMapping,
  };
}

function externalUser(value: unknown): ExternalUserDto | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  return typeof raw["openId"] === "string" && raw["openId"] !== "" ? { openId: raw["openId"], name: typeof raw["name"] === "string" ? raw["name"] : "" } : null;
}

function proposalResult(value: unknown): ChangeProposalResultDto | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const result: ChangeProposalResultDto = {};
  for (const key of ["code", "message", "field", "recordId"] as const) {
    if (typeof raw[key] === "string") result[key] = raw[key];
  }
  return Object.keys(result).length === 0 ? null : result;
}

/** 提案里的一个字段：名字不能为空，追加的取值必须是文字。 */
function cleanField(value: unknown): ChangeProposalFieldDto | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const name = typeof raw["name"] === "string" ? raw["name"].trim() : "";
  const mode = raw["mode"];
  if (name === "" || (mode !== "set" && mode !== "append") || (mode === "append" && typeof raw["value"] !== "string")) return null;
  return {
    fieldId: typeof raw["fieldId"] === "string" && raw["fieldId"] !== "" ? raw["fieldId"] : null,
    name,
    mode,
    value: raw["value"] ?? null,
    text: typeof raw["text"] === "string" ? raw["text"] : "",
  };
}

/** 写入记录的请求体（字段数、取值长度的截断在远程服务里做，夹具只挡结构不对的）。 */
function writeRecordFrom(body: Record<string, unknown>): ExternalWriteRecordDto | null {
  const operation = body["operation"];
  if (typeof operation !== "string" || !(EXTERNAL_WRITE_OPERATIONS as readonly string[]).includes(operation)) return null;
  if (typeof body["recordId"] !== "string" || !Array.isArray(body["fields"])) return null;
  const larkUser = externalUser(body["larkUser"]);
  const origin = body["origin"];
  if (larkUser === null || origin === null || typeof origin !== "object" || Array.isArray(origin)) return null;
  const originRaw = origin as Record<string, unknown>;
  if (originRaw["kind"] !== "session" && originRaw["kind"] !== "proposal") return null;
  const fields: ExternalWriteRecordDto["fields"] = [];
  for (const entry of body["fields"] as unknown[]) {
    const field = entry as { name?: unknown; value?: unknown };
    if (typeof field.name !== "string" || typeof field.value !== "string") return null;
    fields.push({ name: field.name, value: field.value });
  }
  return {
    operation: operation as ExternalWriteOperation,
    recordId: body["recordId"],
    fields,
    larkUser,
    origin: { kind: originRaw["kind"], ref: typeof originRaw["ref"] === "string" ? originRaw["ref"] : null },
  };
}
