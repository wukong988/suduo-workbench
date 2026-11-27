import type { TurnRef } from "@suduo/client-contracts";

export type LastTurnOutcome = "completed" | "failed" | "interrupted" | null;

export interface SessionRunStatusEvent {
  sessionId: string;
  seq: number;
  type:
    | "turn.started"
    | "turn.completed"
    | "turn.interrupted"
    | "turn.start-failed"
    | "background.tasks-updated";
  turnRef: TurnRef | null;
  turnStatus: string | null;
  /** 事件时间（毫秒）；老调用方可不传。 */
  ts?: number;
  /** `background.tasks-updated` 的活跃任务数。 */
  backgroundTaskCount?: number;
  /** `background.tasks-updated` 的首个任务标题。 */
  backgroundTitle?: string | null;
  /** 最后一个后台任务刚结束、正在等待汇总轮开始。 */
  awaitingFollowup?: boolean;
}

export interface SessionRunStatusSummary {
  running: boolean;
  backgroundTaskCount: number;
  backgroundTitle: string | null;
  lastTurnOutcome: LastTurnOutcome;
  /** 正在跑的回合或后台任务里最早开始的那个的开始时间；没在跑为 null。 */
  runningSince: number | null;
  /** 正在跑的前台回合里最早开始的那个的 turn.started 序号（用来找它之后的步骤）；只有后台在跑或没在跑时为 null。 */
  runningFromSeq: number | null;
}

/**
 * 将一批会话的回合与后台任务事件归约为左栏运行态摘要。
 * 调用方传入会话集合，因此即使完全无事件的会话也会得到空闲摘要。
 */
export function reduceSessionRunStatuses(
  sessionIds: readonly string[],
  events: readonly SessionRunStatusEvent[],
): Map<string, SessionRunStatusSummary> {
  const states = new Map<string, {
    runningTurns: Map<string, { running: boolean; startedTs: number | null; startedSeq: number }>;
    lastTurnOutcome: LastTurnOutcome;
    backgroundCount: number;
    backgroundTitle: string | null;
    backgroundSince: number | null;
    awaitingFollowup: boolean;
  }>();
  for (const sessionId of sessionIds) {
    states.set(sessionId, {
      runningTurns: new Map(),
      lastTurnOutcome: null,
      backgroundCount: 0,
      backgroundTitle: null,
      backgroundSince: null,
      awaitingFollowup: false,
    });
  }

  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    const state = states.get(event.sessionId);
    if (!state) continue;

    if (event.type === "background.tasks-updated") {
      const count = Math.max(0, event.backgroundTaskCount ?? 0);
      const followup = event.awaitingFollowup === true;
      if (count > 0 || followup) {
        if (state.backgroundSince === null) {
          state.backgroundSince = event.ts ?? null;
        }
        state.backgroundCount = count;
        state.backgroundTitle = event.backgroundTitle ?? null;
        state.awaitingFollowup = followup;
      } else {
        state.backgroundCount = 0;
        state.backgroundTitle = null;
        state.backgroundSince = null;
        state.awaitingFollowup = false;
      }
      continue;
    }

    if (event.type === "turn.started") {
      // 汇总轮已经开起来了，衔接等待标记自然交棒给前台回合。
      state.awaitingFollowup = false;
    } else if (event.type === "turn.completed") {
      state.lastTurnOutcome = event.turnStatus === "failed" ? "failed" : "completed";
    } else if (event.type === "turn.interrupted") {
      state.lastTurnOutcome = "interrupted";
    } else if (event.type === "turn.start-failed") {
      state.lastTurnOutcome = "failed";
    }

    if (event.turnRef !== null) {
      state.runningTurns.set(event.turnRef.threadId + "\0" + event.turnRef.turnId, {
        running: event.type === "turn.started",
        startedTs: event.ts ?? null,
        startedSeq: event.seq,
      });
    }
  }

  return new Map(
    [...states.entries()].map(([sessionId, state]) => {
      const runningTurns = [...state.runningTurns.values()]
        .filter((turn) => turn.running)
        .sort((left, right) => left.startedSeq - right.startedSeq);
      const bgEffectiveCount = state.backgroundCount > 0 ? state.backgroundCount : state.awaitingFollowup ? 1 : 0;
      const foregroundRunning = runningTurns.length > 0;
      const running = foregroundRunning || bgEffectiveCount > 0;
      return [
        sessionId,
        {
          running,
          backgroundTaskCount: bgEffectiveCount,
          backgroundTitle: bgEffectiveCount > 0 ? state.backgroundTitle : null,
          lastTurnOutcome: state.lastTurnOutcome,
          runningSince: foregroundRunning
            ? (runningTurns[0]?.startedTs ?? null)
            : bgEffectiveCount > 0
              ? state.backgroundSince
              : null,
          runningFromSeq: foregroundRunning ? (runningTurns[0]?.startedSeq ?? null) : null,
        },
      ];
    }),
  );
}
