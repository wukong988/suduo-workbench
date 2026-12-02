import type {
  AgentDto,
  AgentRunSummaryDto,
  AgentShareDto,
  AgentShareRequestDto,
  ChangeProposalDto,
  RoomDto,
  RoomEventDto,
  RoomMessageDto,
  SessionShareDto,
} from "@suduo/cloud-contracts";

/** 房间事件（内部可带仅限本机 SSE 过滤用的标记，发往客户端前一律由 `roomEventForViewer` 剥离）。 */
export interface RoomEventRecord extends RoomEventDto {
  /** 仅用于 `room.session_shares`：true 表示本次由列出改为不列出，非主人需收到不带 `sessionShare` 的刷新通知。 */
  readonly notifyUnlisted?: boolean;
}

/** 还没分配序号的房间事件：服务返回，路由层在事务提交后交给 RealtimeHub 发布。 */
export type RoomEventDraft = Omit<RoomEventRecord, "id" | "occurredAt">;

/** 写操作的结果 + 提交后要推送的房间事件。 */
export interface WithEvents<T> {
  value: T;
  events: RoomEventDraft[];
}

/**
 * 推送发给这个项目的所有成员（`/v2/events` 按连接的成员身份过滤），`viewer` 只对请求人有意义：
 * 事件里的房间一律带「中性」视角（未读 0），客户端应保留自己缓存里的 viewer。
 */
export function broadcastRoom(room: RoomDto): RoomDto {
  return {
    ...room,
    viewer: {
      joined: room.kind === "project_default",
      lastReadSeq: 0,
      unreadCount: 0,
      mentionCount: 0,
    },
  };
}

export const roomEvent = {
  changed(room: RoomDto): RoomEventDraft {
    return { type: "room.changed", projectId: room.projectId, roomId: room.id, room: broadcastRoom(room) };
  },
  members(room: RoomDto): RoomEventDraft {
    return { type: "room.members", projectId: room.projectId, roomId: room.id, room: broadcastRoom(room) };
  },
  message(projectId: string, message: RoomMessageDto): RoomEventDraft {
    return { type: "room.message", projectId, roomId: message.roomId, message };
  },
  run(projectId: string, run: AgentRunSummaryDto): RoomEventDraft {
    return { type: "room.run", projectId, roomId: run.roomId, run };
  },
  shares(projectId: string, share: AgentShareDto): RoomEventDraft {
    return { type: "room.shares", projectId, roomId: share.roomId, share };
  },
  sessionShares(
    projectId: string,
    sessionShare: SessionShareDto,
    options?: { notifyUnlisted?: boolean },
  ): RoomEventDraft {
    return {
      type: "room.session_shares",
      projectId,
      roomId: sessionShare.roomId,
      sessionShare,
      ...(options?.notifyUnlisted ? { notifyUnlisted: true } : {}),
    };
  },
  shareRequest(projectId: string, shareRequest: AgentShareRequestDto): RoomEventDraft {
    return { type: "room.share_request", projectId, roomId: shareRequest.roomId, shareRequest };
  },
  /** 改动提案新建或有了新决定（X6）：带提案的最新样子（含推出的状态，对谁都一样）。 */
  changeProposal(projectId: string, proposal: ChangeProposalDto): RoomEventDraft {
    return { type: "room.change_proposal", projectId, roomId: proposal.roomId, proposal };
  },
  agentPresence(agent: AgentDto): RoomEventDraft {
    return { type: "agent.presence", projectId: null, roomId: null, agent };
  },
  userPresence(userId: string, online: boolean): RoomEventDraft {
    return { type: "user.presence", projectId: null, roomId: null, user: { id: userId, online } };
  },
};

/**
 * 按连接用户裁剪要推给 SSE 的房间事件：
 * - 非 `room.session_shares` 事件原样发；
 * - `room.session_shares`：
 *   - `listed === true`（或不带正文）：全员原样发（剥离内部标记）；
 *   - `listed === false`：主人原样发（剥离内部标记）；
 *     非主人：仅当本次由列出改成不列出（`notifyUnlisted === true`）时，发一条不带 `sessionShare` 正文的刷新通知，
 *     原本就不列出的开、改、关、到期一律不发（返回 null）。
 */
export function roomEventForViewer(event: RoomEventRecord, viewerId: string): RoomEventDto | null {
  if (event.type !== "room.session_shares") return event;
  const { notifyUnlisted, ...wire } = event;
  if (wire.sessionShare === undefined || wire.sessionShare.listed) return wire;
  if (wire.sessionShare.owner.id.toLowerCase() === viewerId.toLowerCase()) return wire;
  if (notifyUnlisted) {
    return {
      id: wire.id,
      type: wire.type,
      projectId: wire.projectId,
      roomId: wire.roomId,
      occurredAt: wire.occurredAt,
    };
  }
  return null;
}
