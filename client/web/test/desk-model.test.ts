import type { DeskItemDto } from "@suduo/client-contracts";
import { describe, expect, it } from "vitest";
import { applyDeskItem, columnOf, deskBadgeCount, filterByProject, groupDesk, removeDeskItem, startOfToday } from "../src/features/desk/model.js";

/** 「进行中」看板的分列与排序（进行中看板与会话完成提醒 B3、B7）。 */

const NOW = new Date(2026, 11, 6, 15, 0, 0).getTime();
const HOUR = 3_600_000;

function item(id: string, options: {
  needs?: number[];
  running?: number | null;
  unread?: boolean;
  finishedAt?: number | null;
  lastActivityAt?: number;
  mark?: "done" | "parked" | "blocked" | null;
  remoteProjectId?: string | null;
} = {}): DeskItemDto {
  return {
    session: {
      id,
      title: id,
      createdAt: NOW - 48 * HOUR,
      lastActivityAt: options.lastActivityAt ?? NOW - HOUR,
      project: { id: "p", name: "P", rootPath: "/", state: "active", remoteProjectId: options.remoteProjectId ?? "rp1" },
      readState: { unread: options.unread ?? false, finishedAt: options.finishedAt ?? null, outcome: null },
    } as DeskItemDto["session"],
    treeRunning: options.running !== undefined && options.running !== null,
    treeRunningSince: options.running ?? null,
    needs: (options.needs ?? []).map((createdAt, index) => ({ id: `${id}-${String(index)}`, kind: "approval", summary: "", createdAt, sessionId: id })),
    mark: { mark: options.mark ?? null, noteFirstLine: null, noteHasMore: false },
  };
}

describe("看板分列", () => {
  it("优先级：需要我 > 在跑 > 完成没看 > 今天看过；标了已结束 / 搁置的不进「今天看过」；更早的不显示", () => {
    const today = startOfToday(NOW);
    expect(columnOf(item("a", { needs: [1], running: 1, unread: true }), today)).toBe("needs_me");
    expect(columnOf(item("b", { running: 1, unread: true }), today)).toBe("running");
    expect(columnOf(item("c", { unread: true, mark: "done" }), today)).toBe("unread");
    expect(columnOf(item("d"), today)).toBe("seen_today");
    expect(columnOf(item("e", { mark: "done" }), today)).toBeNull();
    expect(columnOf(item("f", { mark: "parked" }), today)).toBeNull();
    expect(columnOf(item("g", { lastActivityAt: today - 1 }), today)).toBeNull();
  });

  it("排序：需要我等得久的在前；在跑开始早的在前；没看 / 看过最近的在前", () => {
    const columns = groupDesk(
      [
        item("n2", { needs: [20] }),
        item("n1", { needs: [10] }),
        item("r2", { running: 200 }),
        item("r1", { running: 100 }),
        item("u1", { unread: true, finishedAt: NOW - 3 * HOUR }),
        item("u2", { unread: true, finishedAt: NOW - HOUR }),
        item("s1", { lastActivityAt: NOW - 3 * HOUR }),
        item("s2", { lastActivityAt: NOW - HOUR }),
      ],
      NOW,
    );
    expect(columns.needs_me.map((entry) => entry.session.id)).toEqual(["n1", "n2"]);
    expect(columns.running.map((entry) => entry.session.id)).toEqual(["r1", "r2"]);
    expect(columns.unread.map((entry) => entry.session.id)).toEqual(["u2", "u1"]);
    expect(columns.seen_today.map((entry) => entry.session.id)).toEqual(["s2", "s1"]);
    expect(deskBadgeCount(columns)).toBe(4);
  });

  it("按项目过滤、单项更新与移除", () => {
    const items = [item("a"), item("b", { remoteProjectId: "rp2" })];
    expect(filterByProject(items, "rp2").map((entry) => entry.session.id)).toEqual(["b"]);
    expect(filterByProject(items, null)).toHaveLength(2);
    const updated = applyDeskItem(items, item("a", { unread: true }));
    expect(updated[0]!.session.readState?.unread).toBe(true);
    expect(applyDeskItem(items, item("c"))).toHaveLength(3);
    expect(removeDeskItem(items, "a").map((entry) => entry.session.id)).toEqual(["b"]);
  });
});
