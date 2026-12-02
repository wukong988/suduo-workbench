import { describe, expect, it } from "vitest";
import { SchedulerCancelledError, TurnScheduler } from "../src/application/scheduler/turn-scheduler.js";

/** 本机回合调度（多 Agent 协作 S8，需求 4.11；2026-10-23 起不限同时运行的数量，同一会话一次一个回合）。 */

function setup() {
  let clock = 1_000;
  const scheduler = new TurnScheduler({ now: () => (clock += 1) });
  const request = (sessionId: string, agentId: string, source: "user" | "delegate" | "room" | "review" | "trial" = "user") =>
    scheduler.request({ sessionId, agentId, source, label: sessionId });
  const settled = async (promise: Promise<void>) => {
    let state = "pending";
    promise.then(
      () => (state = "admitted"),
      (error: unknown) => (state = error instanceof SchedulerCancelledError ? "cancelled" : "failed"),
    );
    await Promise.resolve();
    await Promise.resolve();
    return state;
  };
  return { scheduler, request, settled };
}

describe("回合调度", () => {
  it("不限同时运行的数量：不同会话的回合一来就放行，同一家、不同家都一样", () => {
    const { scheduler, request } = setup();
    const tickets = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"].map((sessionId, index) =>
      request(sessionId, index % 2 === 0 ? "codex" : "claude-code", index > 5 ? "delegate" : "user"),
    );
    expect(tickets.every((ticket) => ticket.immediate)).toBe(true);
    expect(scheduler.snapshot().running).toHaveLength(10);
    expect(scheduler.snapshot().queued).toEqual([]);
  });

  it("同一会话一次只放行一个；先跑这个移到队首；取消排队的让等的人收到取消", async () => {
    const { scheduler, request, settled } = setup();
    const first = request("s1", "codex");
    const second = request("s1", "codex");
    const third = request("s1", "codex");
    expect([first.immediate, second.immediate, third.immediate]).toEqual([true, false, false]);
    expect(scheduler.promote(third.id)).toBe(true);
    expect(scheduler.snapshot().queued.map((item) => item.position)).toEqual([1, 2]);
    expect(scheduler.snapshot().queued[0]?.id).toBe(third.id);
    expect(scheduler.cancel(second.id)).toBe(true);
    expect(await settled(second.admitted)).toBe("cancelled");
    first.release();
    expect(await settled(third.admitted)).toBe("admitted");
    expect(scheduler.cancel(third.id)).toBe(false);
  });

  it("排队位置只数同一会话里排在前面的（别的会话不挡它）", () => {
    const { scheduler, request } = setup();
    request("s1", "codex");
    request("s2", "codex");
    const s1a = request("s1", "codex");
    const s2a = request("s2", "codex");
    const s1b = request("s1", "codex");
    expect([scheduler.position(s1a.id), scheduler.position(s2a.id), scheduler.position(s1b.id)]).toEqual([1, 1, 2]);
    expect(scheduler.snapshot().queued.map((item) => [item.sessionId, item.position])).toEqual([
      ["s1", 1],
      ["s2", 1],
      ["s1", 2],
    ]);
    expect(scheduler.sessionPosition("s2")).toBe(1);
    expect(scheduler.sessionPosition("s3")).toBeNull();
  });

  it("开不起来就注销；重复注销无害；对账把账本里已经不在跑的回合注销，同一会话后面的接着放行", async () => {
    const { scheduler, request, settled } = setup();
    const first = request("s1", "codex");
    const second = request("s1", "codex");
    first.release();
    first.release();
    expect(await settled(second.admitted)).toBe("admitted");
    second.started("t2");
    const third = request("s1", "codex");
    scheduler.reconcile(() => ["t2"]);
    expect(await settled(third.admitted)).toBe("pending");
    scheduler.reconcile(() => []);
    expect(await settled(third.admitted)).toBe("admitted");
    // 放行后一直没开起来（开回合卡住）：过了老化时间、账本里也没在跑，注销，同一会话后面的放行。
    const fourth = request("s1", "codex");
    expect(await settled(fourth.admitted)).toBe("pending");
    scheduler.reconcile(() => [], 0, 0);
    expect(await settled(fourth.admitted)).toBe("admitted");
  });

  it("运行时自己接着开的回合补登记；还在开的那一项直接记上回合 ID；终态先于登记到达时立即注销", async () => {
    const { scheduler, request, settled } = setup();
    const first = request("s1", "claude");
    first.started("t1");
    scheduler.turnEnded("s1", "t1");
    // Claude 会话内排队的下一轮自己开始了：补登记，同一会话再排的要等它结束。
    scheduler.turnStarted({ sessionId: "s1", agentId: "claude", turnId: "t3", label: "s1" });
    scheduler.turnStarted({ sessionId: "s3", agentId: "claude", turnId: "t9", label: "s3" });
    expect(scheduler.snapshot().running.map((item) => item.turnId)).toEqual(["t3", "t9"]);
    const waiting = request("s1", "claude");
    expect(waiting.immediate).toBe(false);
    scheduler.turnEnded("s1", "t3");
    expect(await settled(waiting.admitted)).toBe("admitted");
    // 刚放行、还在开的那一项：开始事件先到就直接记上回合 ID，不另登记。
    scheduler.turnStarted({ sessionId: "s1", agentId: "claude", turnId: "t4", label: "s1" });
    expect(scheduler.snapshot().running.filter((item) => item.sessionId === "s1")).toHaveLength(1);
    // Agent 自己接着开的回合（trigger agent）不认领还在开的那一项，单独登记。
    const opening = request("s6", "claude");
    expect(await settled(opening.admitted)).toBe("admitted");
    scheduler.turnStarted({ sessionId: "s6", agentId: "claude", turnId: "ta", label: "s6", trigger: "agent" });
    expect(scheduler.snapshot().running.filter((item) => item.sessionId === "s6").map((item) => item.turnId)).toEqual([null, "ta"]);
    // 终态先于 started() 到达。
    const late = request("s5", "codex");
    scheduler.turnEnded("s5", "t5");
    late.started("t5");
    expect(scheduler.sessionRunning("s5")).toBe(false);
  });

  it("按会话取消排队中的（停止级联、归档），取消带原因；还在开的也算会话有待办，被叫停时开起来就回调", async () => {
    const { scheduler, request } = setup();
    const opening = request("s1", "codex");
    expect(scheduler.sessionPending("s1")).toBe(true);
    const stopped: string[] = [];
    expect(scheduler.whenStarted(opening.id, (turnId) => stopped.push(turnId))).toBe(true);
    opening.started("t1");
    expect(stopped).toEqual(["t1"]);
    expect(scheduler.sessionPending("s1")).toBe(false);

    const queued = request("s1", "codex");
    expect(scheduler.sessionQueued("s1")).toBe(true);
    expect(scheduler.cancelSession("s1", "archived")).toBe(1);
    await expect(queued.admitted).rejects.toMatchObject({ reason: "archived" });
  });

  it("runningSource 返回正在跑的回合来源，结束归 null，turnStarted 补登记的按 user 处理", async () => {
    const { scheduler, request, settled } = setup();
    expect(scheduler.runningSource("s1")).toBeNull();

    request("s1", "codex", "room");
    expect(scheduler.runningSource("s1")).toBe("room");
    // 刚放行还在开的 room 回合收到 turn.started 时保持 room 来源。
    scheduler.turnStarted({ sessionId: "s1", agentId: "codex", turnId: "t-room", label: "s1" });
    expect(scheduler.runningSource("s1")).toBe("room");

    const queuedUser = request("s1", "codex", "user");
    expect(queuedUser.immediate).toBe(false);
    scheduler.turnEnded("s1", "t-room");
    expect(await settled(queuedUser.admitted)).toBe("admitted");
    expect(scheduler.runningSource("s1")).toBe("user");
    queuedUser.release();
    expect(scheduler.runningSource("s1")).toBeNull();

    // 运行时自己接着开的回合（未登记，由 turnStarted 补登记）按 user 处理。
    scheduler.turnStarted({ sessionId: "s2", agentId: "claude-code", turnId: "t-auto", label: "s2" });
    expect(scheduler.runningSource("s2")).toBe("user");
    scheduler.turnEnded("s2", "t-auto");
    expect(scheduler.runningSource("s2")).toBeNull();
  });
});
