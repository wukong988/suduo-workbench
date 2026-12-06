import type { DeskAlertKind, DeskItemDto, DeskStreamEvent } from "@suduo/client-contracts";
import { api } from "../../api/client.js";
import { desktopBridge } from "../../desktop/bridge.js";
import type { Messages } from "../../i18n/messages/index.js";
import { showMessage } from "../../ui/message.js";
import { formatRequirementNumber } from "@suduo/cloud-contracts";
import { readNotifyPermission, readNotifyPreference, readNotifySwitch, NOTIFY_IN_APP_KEY } from "../settings/notify-preference.js";
import { isBackgroundHolder } from "./stream.js";

/**
 * 完成提醒（进行中看板与会话完成提醒 §4.2）：任何会话完成、失败或等你确认时，按窗口状态选一种方式提醒。
 * - 窗口在前台、正开着这个会话：不提醒（已经看到了），顺手记为看过；
 * - 窗口在前台、在别处：右下角应用内提示，点了打开那个会话；
 * - 窗口在后台 / 没焦点：系统通知（设置开着且授权了），标题加前缀；只由后台保持连接的那个标签页发（stream.ts）。
 * 同一件事只提醒一次（按 key）；内容只用标题、备注、项目、需求编号，不放 Agent 回答的原文（R7）。
 */
export type DeskAlert = Extract<DeskStreamEvent, { type: "desk.alert" }>;

export interface AlertContext {
  text: Messages["desk"];
  item(sessionId: string): DeskItemDto | undefined;
  openSession(sessionId: string): void;
  openDesk(): void;
}

/** 同时最多几条提醒提示，再多合成一条。 */
const MAX_TOASTS = 3;
/** 完成的提示停留多久；失败、等你确认的不自动消失。 */
const COMPLETED_TOAST_MS = 8_000;
/** 这段时间里的系统通知合成一条。 */
const SYSTEM_COALESCE_MS = 5_000;
/** 在后台的标签页等多久再发系统通知（期间别的标签页说它在前台处理了就不发）。 */
const SYSTEM_DELAY_MS = 300;

const MARK: Record<DeskAlertKind, string> = { completed: "✓", failed: "✕", approval: "●" };
const TITLE_PREFIX = /^[✓●✕] [^·]+ · /u;

const handled = new Set<string>();
const handledElsewhere = new Set<string>();
/** 正显示着的提醒提示：会话 → 到期时间（不自动消失的为 Infinity）。 */
const activeToasts = new Map<string, number>();
let overflow = 0;
let recentSystem: { since: number; count: number } | null = null;
let baseTitle: string | null = null;
let channel: BroadcastChannel | null = null;

function remember(set: Set<string>, key: string): void {
  set.add(key);
  if (set.size > 500) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
}

function openChannel(): BroadcastChannel | null {
  if (channel !== null || typeof BroadcastChannel === "undefined") return channel;
  channel = new BroadcastChannel("suduo.desk");
  channel.onmessage = (event: MessageEvent<{ handled?: unknown }>) => {
    if (typeof event.data?.handled === "string") remember(handledElsewhere, event.data.handled);
  };
  return channel;
}

/** 当前路由正开着的会话（/sessions/:id）。 */
export function currentSessionId(pathname = typeof window === "undefined" ? "" : window.location.pathname): string | null {
  const match = /^\/sessions\/([^/?#]+)/u.exec(pathname);
  return match?.[1] === undefined ? null : decodeURIComponent(match[1]);
}

function inFront(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

/** 提醒里的第二行：备注第一行；没写备注时项目名与需求编号。 */
export function alertDetail(item: DeskItemDto | undefined): string {
  if (item === undefined) return "";
  if (item.mark.noteFirstLine !== null) return item.mark.noteFirstLine;
  const requirement = item.session.requirement;
  return [item.session.project.name, requirement?.number == null ? null : formatRequirementNumber(requirement.number)]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
}

export function handleAlert(alert: DeskAlert, context: AlertContext): void {
  if (handled.has(alert.key)) return;
  remember(handled, alert.key);
  openChannel();
  if (inFront()) {
    channel?.postMessage({ handled: alert.key });
    const current = currentSessionId();
    if (current === alert.sessionId || current === alert.sourceSessionId) {
      // 正看着它：一轮结束直接算看过（等你确认的卡片就在眼前，也不用再提醒）。
      if (alert.kind !== "approval") void api.markSessionSeen(alert.sessionId).catch(() => undefined);
      return;
    }
    if (readNotifySwitch(NOTIFY_IN_APP_KEY)) showToast(alert, context);
    return;
  }
  if (typeof document !== "undefined" && document.visibilityState === "hidden") setTitlePrefix(alert, context);
  if (!isBackgroundHolder()) return;
  globalThis.setTimeout(() => {
    if (handledElsewhere.has(alert.key)) return;
    showSystem(alert, context);
  }, SYSTEM_DELAY_MS);
}

function titleOf(alert: DeskAlert, context: AlertContext): string {
  const item = context.item(alert.sessionId);
  const name = item?.session.title === undefined || item.session.title === "" ? context.text.alert.fallbackSession : item.session.title;
  return `${context.text.alert.label[alert.kind]} · ${name}`;
}

function showToast(alert: DeskAlert, context: AlertContext): void {
  const now = Date.now();
  for (const [sessionId, until] of activeToasts) if (until <= now) activeToasts.delete(sessionId);
  if (activeToasts.size === 0) overflow = 0;
  const id = `desk:${alert.sessionId}`;
  if (!activeToasts.has(alert.sessionId) && activeToasts.size >= MAX_TOASTS) {
    overflow += 1;
    showMessage(context.text.alert.more(overflow), "info", {
      id: "desk:more",
      duration: Infinity,
      action: { label: context.text.alert.viewDesk, onClick: () => context.openDesk() },
    });
    return;
  }
  const duration = alert.kind === "completed" ? COMPLETED_TOAST_MS : Infinity;
  activeToasts.set(alert.sessionId, now + duration);
  const detail = alertDetail(context.item(alert.sessionId));
  showMessage(detail === "" ? titleOf(alert, context) : `${titleOf(alert, context)}\n${detail}`, alert.kind === "completed" ? "success" : alert.kind === "failed" ? "error" : "warning", {
    id,
    duration,
    action: {
      label: context.text.alert.open,
      onClick: () => {
        activeToasts.delete(alert.sessionId);
        context.openSession(alert.sessionId);
      },
    },
  });
}

function showSystem(alert: DeskAlert, context: AlertContext): void {
  if (!readNotifyPreference() || readNotifyPermission() !== "granted") return;
  const now = Date.now();
  const coalesce = recentSystem !== null && now - recentSystem.since < SYSTEM_COALESCE_MS;
  recentSystem = coalesce && recentSystem !== null ? { since: recentSystem.since, count: recentSystem.count + 1 } : { since: now, count: 1 };
  try {
    const notification =
      coalesce && recentSystem.count > 1
        ? new Notification(context.text.alert.systemSummary(recentSystem.count), { body: context.text.alert.systemSummaryBody, tag: "suduo-desk" })
        : new Notification(titleOf(alert, context), { body: alertDetail(context.item(alert.sessionId)), tag: `suduo-session-${alert.sessionId}` });
    const summary = coalesce && recentSystem.count > 1;
    notification.onclick = () => {
      // 桌面应用里窗口可能关到了菜单栏 / 通知区域，请外壳把它带到前面。
      desktopBridge()?.showWindow();
      window.focus();
      if (summary) context.openDesk();
      else context.openSession(alert.sessionId);
      notification.close();
    };
  } catch {
    // 某些环境不允许页面直接构造通知，标题前缀已足够。
  }
}

function setTitlePrefix(alert: DeskAlert, context: AlertContext): void {
  baseTitle ??= document.title.replace(TITLE_PREFIX, "");
  document.title = `${MARK[alert.kind]} ${context.text.alert.label[alert.kind]} · ${baseTitle}`;
}

/** 回到页面时去掉标题前缀；返回退订。 */
export function installTitleRestore(): () => void {
  if (typeof document === "undefined") return () => undefined;
  const restore = () => {
    if (document.visibilityState !== "visible" || baseTitle === null) return;
    document.title = baseTitle;
    baseTitle = null;
  };
  document.addEventListener("visibilitychange", restore);
  return () => {
    document.removeEventListener("visibilitychange", restore);
    restore();
  };
}

/** 测试用：清掉去重与合并的状态。 */
export function resetNotifier(): void {
  handled.clear();
  handledElsewhere.clear();
  activeToasts.clear();
  overflow = 0;
  recentSystem = null;
  baseTitle = null;
  channel?.close();
  channel = null;
}
