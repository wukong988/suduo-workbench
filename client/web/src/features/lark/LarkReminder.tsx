import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { useLarkConnection } from "./connection.js";
import { LarkLoginDialog } from "./LarkLoginDialog.js";

const NOTIFIED_KEY = "suduo.lark.reloginNotified";
/** 讨论任务读不到 Lark 的提醒（X5）：按「原因:开始时刻」记，同一次只提醒一回。 */
const ROOM_TASK_NOTIFIED_KEY = "suduo.lark.roomTaskNotified";

/** 本机存储不可用时，至少这个标签页里不重复。 */
let notifiedInMemory = 0;
let roomTaskNotifiedInMemory = "";

/**
 * 这次「讨论里有人 @ 了你的 Agent，但这台电脑读不到那一行」要不要提醒（需求 11.2 提醒规则）：同一种情况（原因 + 开始时刻）
 * 多个标签页、重启后都只提醒一次；先记再提醒。
 */
export function claimLarkRoomTaskReminder(reason: string, since: number): boolean {
  const key = `${reason}:${String(since)}`;
  if (key === roomTaskNotifiedInMemory) return false;
  roomTaskNotifiedInMemory = key;
  try {
    if (window.localStorage.getItem(ROOM_TASK_NOTIFIED_KEY) === key) return false;
    window.localStorage.setItem(ROOM_TASK_NOTIFIED_KEY, key);
  } catch {
    // 本机存储不可用：只按这个标签页记。
  }
  return true;
}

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
  roomTaskNotifiedInMemory = "";
}

/**
 * 登录从可用变成「需要重新登录」时，右下角提醒一次「Lark 登录已过期 · 重新登录」（需求 11.2 提醒规则、F6）；
 * 点「重新登录」就地弹出登录弹窗。之后只在用到 Lark 的地方就地提示（LarkGate）。挂在应用外壳上。
 * 讨论里有人 @ 了你的 Agent、而这台电脑读不到那一行时（X5，需求 11.2「所有者那边」）：同样提醒一次——没登录给「用 Lark 登录」，
 * 打不开这一行给「在 Lark 打开」（去申请权限）；侧栏「设置 › Lark」的提醒点由 larkAlert 给。
 */
export function LarkReminder() {
  const t = useT();
  const connection = useLarkConnection().data;
  const [open, setOpen] = useState(false);
  const since = connection?.kind === "needs_relogin" ? connection.reloginSince : null;
  const notice = connection?.roomTaskNotice ?? null;
  const loginMode = connection?.kind === "needs_relogin" ? "relogin" : "login";
  const navigate = useNavigate();
  const noApp = connection?.kind === "no_app";

  useEffect(() => {
    if (since === null || !claimLarkReloginReminder(since)) return;
    showMessage(t.lark.reminder.expired, "warning", {
      id: "lark-relogin",
      action: { label: t.lark.reminder.relogin, onClick: () => setOpen(true) },
    });
    // 文字随语言变，不影响「提醒一次」：只跟着这次过期走。
  }, [since]);

  useEffect(() => {
    if (notice === null || !claimLarkRoomTaskReminder(notice.reason, notice.since)) return;
    const url = notice.url;
    if (notice.reason === "signed_out") {
      // 还没设置应用时先去设置（设置好再登录），其余就地登录。
      showMessage(t.lark.reminder.roomTaskSignedOut, "warning", {
        id: "lark-room-task",
        action: noApp
          ? { label: t.larkBoard.session.gate.goSetup, onClick: () => void navigate({ to: "/settings/$section", params: { section: "lark" } }) }
          : { label: t.lark.reminder.signIn, onClick: () => setOpen(true) },
      });
      return;
    }
    showMessage(t.lark.reminder.roomTaskNoAccess, "warning", {
      id: "lark-room-task",
      ...(url === null ? {} : { action: { label: t.lark.reminder.openInLark, onClick: () => void window.open(url, "_blank", "noopener,noreferrer") } }),
    });
    // 只跟着这一次的原因与开始时刻走。
  }, [notice?.reason, notice?.since]);

  return <LarkLoginDialog open={open} onOpenChange={setOpen} mode={loginMode} />;
}
