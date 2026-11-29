import type { EventEnvelope, JsonValue, Locale } from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import type { SessionRecord } from "../../infrastructure/db/repositories/session-repository.js";
import type { ProjectedRound } from "../context/session-projection.js";
import type { TurnNote } from "../message-service.js";
import { leadWorkerNames, leadWorkers } from "./lead-brief.js";

/**
 * 零派工提醒（分工优先级与零派工提醒 4.3）：「主理 + 执行」的会话里一轮结束时，主理自己改了文件、而这个会话一次都没派过工，
 * 人下一次在这个会话里说话时，SuDuo 在给 Agent 的输入后面附一句，由它自己决定接下来派不派、或向用户说明为什么不派。
 * 只给 Agent、一个会话只提一次、不为此开新回合、不叫人（ADR-0030：不新增只属于委派的人工确认）。
 * 「提过了」只记在内存里：本机服务重启后同一个会话最多再提一次。
 */
export class LeadNudge {
  /** 该提、还没附出去的会话。 */
  private readonly due = new Set<string>();
  /** 提过了、或已经派过工（不用再看）的会话。 */
  private readonly done = new Set<string>();

  constructor(
    private readonly deps: {
      sessions: { getById(sessionId: string): SessionRecord | null };
      /** 这个会话发起过的委派（不分谁发起的：人 @ 的也算它派过）。 */
      delegations: { listByParent(parentSessionId: string): readonly unknown[] };
      rounds(sessionId: string): readonly ProjectedRound[];
    },
  ) {}

  /** 跟着全部会话的事件：回合正常结束时看这一轮。 */
  onEvent(event: EventEnvelope<string, JsonValue>): void {
    if (event.type !== "turn.completed") return;
    const sessionId = event.sessionId;
    if (this.done.has(sessionId) || this.due.has(sessionId)) return;
    const status = turnStatus(event.payload);
    if (status === "interrupted" || status === "failed") return;
    const session = this.deps.sessions.getById(sessionId);
    if (session === null || session.state !== "active" || session.kind !== "normal") return;
    if (leadWorkers(session, session.agentId).length === 0) return;
    if (this.deps.delegations.listByParent(sessionId).length > 0) {
      this.done.add(sessionId);
      return;
    }
    const rounds = this.deps.rounds(sessionId);
    const last = rounds[rounds.length - 1];
    if (last === undefined || last.files.length === 0) return;
    this.due.add(sessionId);
  }

  /** 人说话时附给 Agent 的那句；`delivered()` 在回合开起来之后调。 */
  pendingNote(sessionId: string, locale: Locale): TurnNote | null {
    if (!this.due.has(sessionId)) return null;
    const session = this.deps.sessions.getById(sessionId);
    const workers = session === null ? [] : leadWorkers(session, session.agentId);
    // 这期间关掉了分工、或已经派过了：不提。
    if (session === null || workers.length === 0 || this.deps.delegations.listByParent(sessionId).length > 0) {
      this.due.delete(sessionId);
      return null;
    }
    // 这一条要附完整的主理说明（中途刚打开分工）：说明里已经有「一次都没派要说明原因」，不重复提。
    if (session.leadBriefState === "pending_on") {
      this.due.delete(sessionId);
      this.done.add(sessionId);
      return null;
    }
    return {
      text: messagesFor(locale).acceptance.lead.noDelegationNote(leadWorkerNames(workers)),
      delivered: () => {
        this.due.delete(sessionId);
        this.done.add(sessionId);
      },
    };
  }
}

function turnStatus(payload: JsonValue): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const turn = (payload as Record<string, JsonValue>)["turn"];
  if (typeof turn !== "object" || turn === null || Array.isArray(turn)) return null;
  const status = (turn as Record<string, JsonValue>)["status"];
  return typeof status === "string" ? status : null;
}
