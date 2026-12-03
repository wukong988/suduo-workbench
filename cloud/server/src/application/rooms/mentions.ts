import type { RoomMentionDto, RoomMentionInput } from "@suduo/cloud-contracts";
import type { QueryExecutor } from "../../infrastructure/database.js";
import type { AgentRepository } from "../../infrastructure/rooms/agent-repository.js";
import type { AgentRunRepository } from "../../infrastructure/rooms/run-repository.js";
import type { SessionShareRepository } from "../../infrastructure/rooms/session-share-repository.js";
import { ApplicationError } from "../errors.js";
import { MENTION_ALL_LABEL, RUN_REASONS } from "./constants.js";

export interface ResolveMentionsDeps {
  agents: AgentRepository;
  sessionShares: SessionShareRepository;
}

export interface CreateMentionRunsDeps extends ResolveMentionsDeps {
  runs: AgentRunRepository;
}

export interface CreateMentionRunsInput {
  roomId: string;
  messageId: string;
  threadRootId: string | null;
  actorId: string;
  mentions: readonly RoomMentionDto[];
}

/**
 * 解析消息或分享卡片附言里的 @：
 * @ 的对象必须存在（共享会话必须属于当前房间）；去重；展示文字由服务端生成英文兜底。
 */
export async function resolveRoomMentions(
  executor: QueryExecutor,
  deps: ResolveMentionsDeps,
  roomId: string,
  inputs: readonly RoomMentionInput[],
): Promise<RoomMentionDto[]> {
  const userIds = inputs.flatMap((mention) => (mention.kind === "user" ? [requiredMentionId(mention)] : []));
  const agentIds = inputs.flatMap((mention) => (mention.kind === "agent" ? [requiredMentionId(mention)] : []));
  const sessionIds = inputs.flatMap((mention) => (mention.kind === "session" ? [requiredMentionId(mention)] : []));
  const users = await userNames(executor, userIds);
  const agents = await deps.agents.labels(executor, agentIds);
  const sessions = await deps.sessionShares.labelsInRoom(executor, roomId, sessionIds);
  const missing = [
    ...userIds.filter((id) => !users.has(id.toLowerCase())),
    ...agentIds.filter((id) => !agents.has(id.toLowerCase())),
    ...sessionIds.filter((id) => !sessions.has(id.toLowerCase())),
  ];
  if (missing.length > 0) {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Mentioned person, agent, or session not found", {
      field: "mentions",
      ids: missing,
    });
  }
  const seen = new Set<string>();
  const result: RoomMentionDto[] = [];
  for (const mention of inputs) {
    if (mention.kind === "all") {
      if (seen.has("all")) continue;
      seen.add("all");
      result.push({ kind: "all", id: null, label: MENTION_ALL_LABEL });
      continue;
    }
    const id = requiredMentionId(mention).toLowerCase();
    const key = `${mention.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (mention.kind === "user") {
      result.push({ kind: "user", id, label: users.get(id) ?? "" });
    } else if (mention.kind === "agent") {
      result.push({ kind: "agent", id, label: agents.get(id) ?? "" });
    } else {
      result.push({ kind: "session", id, label: sessions.get(id) ?? "" });
    }
  }
  return result;
}

/**
 * 给 @ 到的共享 Agent 与共享会话建任务（@ 人、@ 所有人不建任务）：
 * 共享开着且在线 = 排队，否则离线（离线不补跑，原因 owner_offline 或 not_shared）。
 */
export async function createRunsForMentions(
  executor: QueryExecutor,
  deps: CreateMentionRunsDeps,
  input: CreateMentionRunsInput,
): Promise<void> {
  const { roomId, messageId, threadRootId, actorId, mentions } = input;
  for (const mention of mentions) {
    if (mention.kind === "agent") {
      const availability = await deps.agents.availability(executor, mention.id, roomId);
      const status = availability.shared && availability.online ? "queued" : "offline";
      await deps.runs.insert(executor, {
        roomId,
        agentId: mention.id,
        triggerMessageId: messageId,
        threadRootId: threadRootId ?? messageId,
        triggeredBy: actorId,
        status,
        reason: status === "queued" ? null : availability.shared ? RUN_REASONS.ownerOffline : RUN_REASONS.notShared,
      });
      continue;
    }
    if (mention.kind === "session") {
      const availability = await deps.sessionShares.availability(executor, mention.id, roomId, actorId);
      if (availability === null) continue;
      const status = availability.shared && availability.online ? "queued" : "offline";
      await deps.runs.insert(executor, {
        roomId,
        agentId: availability.agentId,
        sessionShareId: mention.id,
        triggerMessageId: messageId,
        threadRootId: threadRootId ?? messageId,
        triggeredBy: actorId,
        status,
        reason: status === "queued" ? null : availability.shared ? RUN_REASONS.ownerOffline : RUN_REASONS.notShared,
      });
    }
  }
}

async function userNames(executor: QueryExecutor, userIds: readonly string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const result = await executor.query<{ id: string; display_name: string }>(
    "SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])",
    [[...new Set(userIds)]],
  );
  return new Map(result.rows.map((row) => [row.id, row.display_name]));
}

function requiredMentionId(mention: RoomMentionInput): string {
  if (mention.kind === "all") return "";
  const id = (mention as { id?: unknown }).id;
  if (typeof id !== "string" || id === "") {
    throw new ApplicationError(400, "VALIDATION_ERROR", "Mentions of a person or agent must include an ID", {
      field: "mentions",
    });
  }
  return id;
}
