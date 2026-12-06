/**
 * Dock / 任务栏上的数字（进行中看板与会话完成提醒 §4.2）：页面算好「需要我 + 完成没看」交给外壳。
 * - Mac（Dock）、Linux（Unity 一类）用 app.setBadgeCount；Windows 的 setBadgeCount 不显示数字，数字变多且窗口不在前台时闪一下任务栏按钮。
 * - 页面传来的值只认 0–9999 的整数，其余忽略。
 */
export const MAX_BADGE_COUNT = 9999;

export function normalizeBadgeCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return Math.min(value, MAX_BADGE_COUNT);
}

export interface BadgeHost {
  platform: NodeJS.Platform;
  setBadgeCount(count: number): void;
  /** 窗口在不在前台；没有窗口为 null。 */
  windowFocused(): boolean | null;
  flashFrame(flag: boolean): void;
}

export class BadgeController {
  private current = 0;

  constructor(private readonly host: BadgeHost) {}

  set(value: unknown): void {
    const count = normalizeBadgeCount(value);
    if (count === null || count === this.current) return;
    const grew = count > this.current;
    this.current = count;
    try {
      this.host.setBadgeCount(count);
    } catch {
      // 某些 Linux 桌面不支持：没有数字而已。
    }
    if (this.host.platform === "win32" && grew && this.host.windowFocused() === false) this.host.flashFrame(true);
  }

  /** 退出时清掉，免得 Dock 上留着旧数字。 */
  clear(): void {
    this.current = 0;
    try {
      this.host.setBadgeCount(0);
    } catch {
      // 同上。
    }
  }
}
