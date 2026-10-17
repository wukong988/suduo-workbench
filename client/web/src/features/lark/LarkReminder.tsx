import { useEffect, useState } from "react";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { useLarkConnection } from "./connection.js";
import { LarkLoginDialog } from "./LarkLoginDialog.js";

const NOTIFIED_KEY = "suduo.lark.reloginNotified";

/** 本机存储不可用时，至少这个标签页里不重复。 */
let notifiedInMemory = 0;

/**
 * 这次「需要重新登录」（按它开始的时刻 reloginSince 区分）要不要提醒：本机记下提醒过的时刻，多个标签页、重启后都不重复（需求 11.2）。
 * 先记再提醒：两个标签页同时拿到新状态时，后一个读到已记下的值就不再提醒。
 */
export function claimLarkReloginReminder(since: number): boolean {
  if (since <= notifiedInMemory) return false;
  notifiedInMemory = since;
  try {
    const stored = Number(window.localStorage.getItem(NOTIFIED_KEY) ?? "0");
    if (Number.isFinite(stored) && stored >= since) return false;
    window.localStorage.setItem(NOTIFIED_KEY, String(since));
  } catch {
    // 本机存储不可用：只按这个标签页记。
  }
  return true;
}

/** 仅供测试复位。 */
export function resetLarkReminderForTest(): void {
  notifiedInMemory = 0;
}

/**
 * 登录从可用变成「需要重新登录」时，右下角提醒一次「Lark 登录已过期 · 重新登录」（需求 11.2 提醒规则、F6）；
 * 点「重新登录」就地弹出登录弹窗。之后只在用到 Lark 的地方就地提示（LarkGate）。挂在应用外壳上。
 */
export function LarkReminder() {
  const t = useT();
  const connection = useLarkConnection().data;
  const [open, setOpen] = useState(false);
  const since = connection?.kind === "needs_relogin" ? connection.reloginSince : null;

  useEffect(() => {
    if (since === null || !claimLarkReloginReminder(since)) return;
    showMessage(t.lark.reminder.expired, "warning", {
      id: "lark-relogin",
      action: { label: t.lark.reminder.relogin, onClick: () => setOpen(true) },
    });
    // 文字随语言变，不影响「提醒一次」：只跟着这次过期走。
  }, [since]);

  return <LarkLoginDialog open={open} onOpenChange={setOpen} mode="relogin" />;
}
