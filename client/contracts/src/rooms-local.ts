/**
 * 房间相关、只在本机服务与浏览器之间的契约（远程需求服务不返回它们）。
 */
import type {
  AgentDto,
  AgentRunSummaryDto,
  AgentShareDuration,
  CloseSessionShareRequest,
  SessionShareDto,
} from "@suduo/cloud-contracts";
import type { SessionDto } from "./api.js";

/**
 * 本机服务的上游推送连接断过又连上后，发给浏览器的事件名（无数据）：
 * 浏览器对打开着的房间按 `after=<本地最大序号>` 补拉，并刷新房间列表。
 */
export const ROOM_RESYNC_SSE_EVENT_NAME = "room-resync";

/** `GET /api/v2/agents/self`：本机 Agent 的登记状态（本机服务专有，不经远程转发）。 */
export interface LocalAgentStateDto {
  /** ready = 已登记且在发心跳；unregistered = 还没登记（未登录或本机没开）；unavailable = 登记 / 心跳失败。 */
  status: "ready" | "unregistered" | "unavailable";
  /** Codex（默认登记的那个）。 */
  agent: AgentDto | null;
  /**
   * 本机登记了的全部 Agent（Codex 加上共享过的其他家，多 Agent S6）；旧本机服务不返回。
   * 每家各是一个可 @ 的 Agent。
   */
  agents?: AgentDto[];
  /**
   * 为共享会话登记的种类（讨论与会话互通，ADR-0033）：共享会话还开着时它们要保持在线，「我的 Agent」里不给删除；
   * 只为共享会话登记、做不到只读的种类不能当共享 Agent 用。旧本机服务不返回。
   */
  sessionShareKinds?: string[];
  /** 不是 ready 时给用户看的原因。 */
  message: string | null;
  /** 本机正在为房间执行的任务（所有者视角）：最早开始的那个（旧界面只看它）。 */
  activeRun: AgentRunSummaryDto | null;
  /** 本机正在为房间执行的全部任务（2026-10-23 起不同话题同时执行）；旧本机服务不返回。 */
  activeRuns?: AgentRunSummaryDto[];
  queuedRuns: number;
}

// ───────────────────────────── 共享会话（本机接口契约，讨论与会话互通 S1b） ─────────────────────────────

/** 本机共享会话记录与云端状态的合并视图。 */
export interface LocalSessionShareDto {
  /** 本机共享记录 ID（同时也是传给云端的 clientKey）。 */
  id: string;
  sessionId: string;
  roomId: string;
  /** 讨论房间名（云端查不到时为 null）。 */
  roomName: string | null;
  /** 云端共享 ID（还没建好时为 null）。 */
  remoteShareId: string | null;
  listed: boolean;
  /** 本机未关闭且云端仍开着、未过期。 */
  active: boolean;
  createdAt: number;
  closedAt: number | null;
  /** 云端状态（已关闭、已过期或查不到时为 null）。 */
  remote: SessionShareDto | null;
}

export interface ListLocalSessionSharesResponse {
  items: LocalSessionShareDto[];
}

export interface ShareSessionToRoomRequest {
  roomId: string;
  /** 共享名字；省略时默认取会话标题（截到 120 字）。 */
  name?: string;
  duration: AgentShareDuration;
  expiresAt?: string;
  /** 默认 true；false 为主人一次性 @ 用的未列出共享。 */
  listed?: boolean;
}

export interface UpdateLocalSessionShareRequest {
  name?: string;
  duration?: AgentShareDuration;
  expiresAt?: string;
  listed?: boolean;
}

export type CloseLocalSessionShareRequest = CloseSessionShareRequest;

/** `GET /api/v1/rooms/:roomId/my-sessions`：本机这个项目里可 @ 或共享的主会话。 */
export interface MyRoomSessionDto {
  sessionId: string;
  title: string;
  agentId: string;
  state: SessionDto["state"];
  archived: boolean;
  lastActivityAt: number | null;
  requirement: { id: string; number: number | null; title: string | null } | null;
  /** 在这个讨论里正在生效的共享状态；未共享或已关闭 / 过期为 null。 */
  share: LocalSessionShareDto | null;
}

export interface ListMyRoomSessionsResponse {
  items: MyRoomSessionDto[];
}

/** `POST /api/v1/rooms/:roomId/my-sessions/:sessionId/mention`：拿可用于 @ 的云端共享 ID。 */
export interface MentionSessionTargetResponse {
  shareId: string;
  share: SessionShareDto;
  /** false = 复用已有的 listed 共享；true = 新建或更新了 unlisted 共享。 */
  created: boolean;
}
