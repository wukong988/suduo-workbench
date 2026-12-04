import { REMOTE_KEY_LOGIN_PATH } from "@suduo/client-contracts";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useState } from "react";
import { useT } from "../i18n/provider.js";
import { guessBrowserDeviceName } from "./remote.js";

function readKeyError(): "invalid" | "locked" | null {
  if (typeof window === "undefined" || typeof window.location === "undefined") {
    return null;
  }
  const value = new URLSearchParams(window.location.search).get("keyError");
  if (value === "1") return "invalid";
  if (value === "locked") return "locked";
  return null;
}

/**
 * 远程访问未登录页：经远程域名访问、接口回 401 时整页显示这里。
 * 使用原生 HTML 表单 POST /auth/key（不拦截提交），让系统钥匙串 / 密码管理器可识别并保存密钥；
 * 单栏居中卡片适配手机屏幕，输入框 16px 防 iOS 自动放大。
 */
export function RemotePairingRequiredPage() {
  const t = useT().setup.remotePairing;
  const [showKey, setShowKey] = useState(false);
  const [deviceName, setDeviceName] = useState(() => guessBrowserDeviceName());
  const keyError = readKeyError();

  return (
    <div
      className="flex min-h-full w-full items-center justify-center overflow-auto bg-background px-4 py-8 text-foreground"
      data-testid="remote-pairing-required"
    >
      <main
        className="w-full max-w-[400px] rounded-xl border border-border bg-card p-6 shadow-overlay sm:p-8"
        aria-labelledby="remote-pairing-title"
      >
        <h1 id="remote-pairing-title" className="m-0 mb-1.5 text-page font-semibold">
          {t.title}
        </h1>
        <p className="m-0 mb-6 text-small text-muted-foreground">{t.description}</p>

        {keyError !== null ? (
          <div
            role="alert"
            data-testid="remote-key-error"
            className="mb-4 rounded-md border border-danger/40 bg-danger-soft px-3.5 py-2.5 text-small font-medium text-danger-text"
          >
            {keyError === "locked" ? t.errorLocked : t.errorInvalid}
          </div>
        ) : null}

        <form
          method="post"
          action={REMOTE_KEY_LOGIN_PATH}
          className="flex flex-col gap-4"
          data-testid="remote-key-login-form"
        >
          <input type="hidden" name="username" value="SuDuo" autoComplete="username" />

          <div className="flex flex-col gap-1.5">
            <label htmlFor="remote-key-password" className="text-small font-medium text-foreground">
              {t.keyLabel}
            </label>
            <div className="relative flex items-center">
              <input
                id="remote-key-password"
                name="password"
                type={showKey ? "text" : "password"}
                autoComplete="current-password"
                inputMode="text"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                required
                placeholder={t.keyPlaceholder}
                data-testid="remote-key-password"
                className="h-11 w-full rounded-md border border-border-strong bg-background pl-3.5 pr-12 font-mono text-[16px] text-foreground placeholder:font-sans placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
              />
              <button
                type="button"
                aria-label={showKey ? t.hideKey : t.showKey}
                aria-pressed={showKey}
                onClick={() => setShowKey((prev) => !prev)}
                data-testid="remote-key-toggle-visibility"
                className="absolute right-1 flex size-10 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {showKey ? <EyeOffIcon className="size-4" aria-hidden="true" /> : <EyeIcon className="size-4" aria-hidden="true" />}
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="remote-key-device-name" className="text-small font-medium text-foreground">
              {t.deviceNameLabel}
            </label>
            <input
              id="remote-key-device-name"
              name="name"
              type="text"
              value={deviceName}
              onChange={(event) => setDeviceName(event.target.value)}
              maxLength={60}
              autoComplete="off"
              placeholder={t.deviceNamePlaceholder}
              data-testid="remote-key-device-name"
              className="h-11 w-full rounded-md border border-border-strong bg-background px-3.5 text-[16px] text-foreground placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
            />
          </div>

          <button
            type="submit"
            data-testid="remote-key-submit"
            className="mt-1 h-11 w-full cursor-pointer rounded-md bg-primary px-4 text-[16px] font-medium text-primary-foreground hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card focus-visible:outline-none"
          >
            {t.submit}
          </button>
        </form>

        <p
          className="m-0 mt-5 text-center text-caption leading-relaxed text-muted-foreground"
          data-testid="remote-key-pair-hint"
        >
          {t.pairHint}
        </p>
      </main>
    </div>
  );
}
