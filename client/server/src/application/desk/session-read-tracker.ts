import type { EventEnvelope, JsonValue, SessionFinishOutcome } from "@suduo/client-contracts";
import type { EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { SessionReadRepository } from "../../infrastructure/db/repositories/session-read-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import { reduceSessionRunStatuses } from "../session-run-status-reducer.js";
import type { DeskHub } from "./desk-hub.js";

/** 看板关心的事件：回合起止、后台任务、等你确认的出现与消失。 */
const WATCHED = new Set([
  "turn.started",
  "turn.completed",
  "turn.interrupted",
  "turn.start-failed",
  "background.tasks-updated",
  "approval.requested",
  "approval.resolved",
  "approval.orphaned",
  "approval.delivery-failed",
]);

export interface SessionReadTrackerDependencies {
  reads: Pick<SessionReadRepository, "deskRootOf" | "foldedTree" | "recordFinished">;
  events: Pick<EventRepository, "listRunStatusEventsForSessions">;
  sessions: Pick<SessionRepository, "getById">;
  hub: Pick<DeskHub, "publish">;
}

/**
 * 一轮结束时记未读、发提醒（进行中看板与会话完成提醒 R1、R5）。挂在 EventBroker.subscribeAll 上：
 * 三类 Agent 与 SuDuo 自己合成的回合、审批事件都只经过账本提交后的这一处。
 *
 * - 结束算在看板会话（顺着委派 / 评审往上找到的会话）上，而且要等整棵树都停下：
 *   主理在等执行方时不提醒，执行方全部交回、主理也收尾了才提醒一次。
 * - 看板会话自己失败的那一轮马上算（不等子会话）。
 * - 用户自己停止的（turn.interrupted、或 turn.completed 带 interrupted）不算结束（D6）。
 * - 等你确认不写表（「需要我」由 AttentionService 管），只发一次提醒。
 */
export class SessionReadTracker {
  constructor(private readonly deps: SessionReadTrackerDependencies) {}

  onEvent(event: EventEnvelope<string, JsonValue>): void {
    if (!WATCHED.has(event.type)) return;
    const session = this.deps.sessions.getById(event.sessionId);
    if (session === null || session.kind === "room_task") return;
    const root = this.deps.reads.deskRootOf(event.sessionId);
    if (event.type === "turn.completed" || event.type === "turn.start-failed") {
      const status = event.type === "turn.start-failed" ? "failed" : turnStatusOf(event.payload);
      if (status !== "interrupted") {
        const failed = status === "failed";
        if (failed && event.sessionId === root) {
          this.finish(root, "failed", event);
        } else if (this.treeIdle(root)) {
          // 子会话失败也按看板会话「完成」算：失败的是哪一个，卡片上的子会话摘要里看。
          this.finish(root, "completed", event);
        }
      }
    } else if (event.type === "approval.requested") {
      this.deps.hub.publish({ type: "changed", sessionId: root });
      this.deps.hub.publish({ type: "alert", sessionId: root, sourceSessionId: event.sessionId, kind: "approval", key: `approval:${String(event.seq)}`, at: event.ts });
      return;
    }
    this.deps.hub.publish({ type: "changed", sessionId: root });
  }

  private finish(root: string, outcome: SessionFinishOutcome, event: EventEnvelope<string, JsonValue>): void {
    this.deps.reads.recordFinished(root, outcome, event.seq, event.ts);
    // 先推单项再推提醒：路由在推提醒前会先把攒着的单项发出去，前端收到提醒时看板数据已是新的。
    this.deps.hub.publish({ type: "changed", sessionId: root });
    this.deps.hub.publish({ type: "alert", sessionId: root, sourceSessionId: event.sessionId, kind: outcome, key: `finish:${String(event.seq)}`, at: event.ts });
  }

  /** 整棵树（看板会话 + 委派 / 评审子会话）都没有在跑的回合、也没有在跑的后台任务。 */
  private treeIdle(root: string): boolean {
    const ids = this.deps.reads.foldedTree(root);
    const statuses = reduceSessionRunStatuses(ids, this.deps.events.listRunStatusEventsForSessions(ids));
    for (const status of statuses.values()) {
      if (status.running || status.backgroundTaskCount > 0) return false;
    }
    return true;
  }
}

function turnStatusOf(payload: JsonValue): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const turn = payload["turn"];
  if (turn === null || turn === undefined || typeof turn !== "object" || Array.isArray(turn)) return null;
  const status = turn["status"];
  return typeof status === "string" ? status : null;
}
