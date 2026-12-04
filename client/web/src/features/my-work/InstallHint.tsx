import { ChevronRightIcon, PlusIcon, ShareIcon, SmartphoneIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { isRemote } from "../../app/remote.js";
import { useT } from "../../i18n/provider.js";

/**
 * 「添加到主屏幕」引导提示（手机端适配技术设计 §2.9，原型 01）：
 * 只在 iPhone / iPad 的 Safari 里、经远程访问打开、且尚未从主屏幕全屏打开时，
 * 在「我的工作」顶部显示一次；关闭后记入 localStorage。
 */

export const INSTALL_HINT_DISMISSED_KEY = "suduo.installHint.dismissed";

export interface InstallHintEnv {
  userAgent: string;
  maxTouchPoints: number;
  remote: boolean;
  navigatorStandalone: boolean;
  displayModeStandalone: boolean;
  dismissed: boolean;
}

/** 是否是 iPhone / iPad 的 Safari（排除 iOS 上的 Chrome / Firefox / Edge 等第三方浏览器）。 */
export function isIosSafari(userAgent: string, maxTouchPoints = 0): boolean {
  const isIosDevice =
    /\b(iPhone|iPad|iPod)\b/i.test(userAgent) ||
    (/\bMacintosh\b/i.test(userAgent) && maxTouchPoints > 1);
  if (!isIosDevice) return false;
  if (!/\bSafari\b/i.test(userAgent)) return false;
  if (/\b(CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo)\b/i.test(userAgent)) return false;
  return true;
}

/** 判断当前环境是否应显示「添加到主屏幕」提示。 */
export function shouldShowInstallHint(env: InstallHintEnv): boolean {
  if (env.dismissed) return false;
  if (!env.remote) return false;
  if (env.navigatorStandalone || env.displayModeStandalone) return false;
  return isIosSafari(env.userAgent, env.maxTouchPoints);
}

function readInstallHintEnv(): InstallHintEnv {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const maxTouchPoints = typeof navigator !== "undefined" ? (navigator.maxTouchPoints ?? 0) : 0;
  const navigatorStandalone =
    typeof navigator !== "undefined" && (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const displayModeStandalone =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  let dismissed = false;
  try {
    dismissed = window.localStorage.getItem(INSTALL_HINT_DISMISSED_KEY) === "1";
  } catch {
    // 隐私模式下忽略存储读取失败。
  }
  return {
    userAgent: ua,
    maxTouchPoints,
    remote: isRemote(),
    navigatorStandalone,
    displayModeStandalone,
    dismissed,
  };
}

export function InstallHint({ forceShow = false }: { /** 仅供视觉预览或测试强制展示。 */ forceShow?: boolean } = {}) {
  const t = useT().myWork.installHint;
  const [visible, setVisible] = useState(() => forceShow || shouldShowInstallHint(readInstallHintEnv()));

  if (!visible) return null;

  const dismiss = () => {
    setVisible(false);
    try {
      window.localStorage.setItem(INSTALL_HINT_DISMISSED_KEY, "1");
    } catch {
      // 隐私模式下忽略存储失败。
    }
  };

  return (
    <section
      aria-label={t.title}
      data-testid="install-hint"
      className="rounded-lg border border-border bg-card p-3.5 shadow-raised"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary-text"
        >
          <SmartphoneIcon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-body font-semibold text-foreground">{t.title}</h2>
          <p className="m-0 mt-0.5 text-small text-muted-foreground">{t.description}</p>
        </div>
        <button
          type="button"
          aria-label={t.dismiss}
          data-testid="install-hint-dismiss"
          onClick={dismiss}
          className="-mt-2 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-md bg-muted px-3 py-2 text-small font-medium text-foreground">
        <ShareIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span>{t.stepShare}</span>
        <ChevronRightIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <PlusIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span>{t.stepAdd}</span>
      </div>
    </section>
  );
}
