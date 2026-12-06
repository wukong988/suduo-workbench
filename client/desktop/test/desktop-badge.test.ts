import { describe, expect, it } from "vitest";
import { BadgeController, normalizeBadgeCount } from "../src/main/badge.js";

/** Dock / 任务栏上的数字（进行中看板与会话完成提醒 §4.2）。 */

function host(platform: NodeJS.Platform, focused: boolean | null = false) {
  const calls: Array<[string, unknown]> = [];
  return {
    calls,
    platform,
    setBadgeCount: (count: number) => calls.push(["set", count]),
    windowFocused: () => focused,
    flashFrame: (flag: boolean) => calls.push(["flash", flag]),
  };
}

describe("应用图标上的数字", () => {
  it("只认 0–9999 的整数", () => {
    expect(normalizeBadgeCount(3)).toBe(3);
    expect(normalizeBadgeCount(0)).toBe(0);
    expect(normalizeBadgeCount(123_456)).toBe(9999);
    expect(normalizeBadgeCount(-1)).toBeNull();
    expect(normalizeBadgeCount(1.5)).toBeNull();
    expect(normalizeBadgeCount("3")).toBeNull();
    expect(normalizeBadgeCount(Number.NaN)).toBeNull();
  });

  it("Mac：设数字，没变不重复设，非法值忽略；退出时清掉", () => {
    const mac = host("darwin");
    const badge = new BadgeController(mac);
    badge.set(2);
    badge.set(2);
    badge.set("x");
    badge.set(0);
    badge.set(1);
    badge.clear();
    expect(mac.calls).toEqual([["set", 2], ["set", 0], ["set", 1], ["set", 0]]);
  });

  it("Windows：数字变多且窗口不在前台时闪任务栏；在前台或变少不闪", () => {
    const background = host("win32", false);
    const badge = new BadgeController(background);
    badge.set(1);
    badge.set(0);
    expect(background.calls).toEqual([["set", 1], ["flash", true], ["set", 0]]);
    const front = host("win32", true);
    new BadgeController(front).set(3);
    expect(front.calls).toEqual([["set", 3]]);
  });
});
