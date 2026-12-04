import { LaptopIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { probeRemoteHost } from "../api/connectivity.js";
import { useT } from "../i18n/provider.js";
import { cn } from "@/lib/utils";

/**
 * 远程访问下源站不可达（手机端适配技术设计 §2.8，原型 26）：
 * 手机网络正常且 Cloudflare 隧道可达，但请求未能到达 Mac 上的 SuDuo（502 / 503 / 504 / 520–530 非 SuDuo JSON）。
 * 点击「重试连接」探测 `/healthz`，通了后自动恢复原界面。
 */
export function RemoteHostUnavailablePage({
  onProbe = probeRemoteHost,
}: {
  onProbe?: () => Promise<boolean>;
}) {
  const t = useT().setup.remoteHostUnavailable;
  const [retrying, setRetrying] = useState(false);
  const host = typeof window !== "undefined" ? window.location.hostname : "";

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onProbe();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      className="flex min-h-dvh w-full items-center justify-center overflow-y-auto bg-background px-5 py-8 pt-[calc(var(--safe-top)+32px)] pb-[calc(var(--safe-bottom)+32px)] text-foreground"
      data-testid="remote-host-unavailable"
    >
      <main className="flex w-full max-w-[420px] flex-col gap-4" aria-labelledby="remote-host-unavailable-title">
        <div className="flex size-14 items-center justify-center rounded-lg border border-warning/40 bg-card text-warning shadow-raised">
          <LaptopIcon className="size-6" aria-hidden="true" />
        </div>

        <div className="flex flex-col gap-2">
          <span className="inline-flex w-fit items-center rounded-sm bg-warning-soft px-2.5 py-1 text-caption font-medium text-warning">
            {t.badge}
          </span>
          <h1 id="remote-host-unavailable-title" className="m-0 text-display font-semibold text-foreground">
            {t.title}
          </h1>
          <p className="m-0 text-body text-muted-foreground">{t.body(host)}</p>
        </div>

        <section className="rounded-lg border border-border bg-card p-4" aria-label={t.reasonsTitle}>
          <h2 className="m-0 mb-2 text-body font-semibold text-foreground">{t.reasonsTitle}</h2>
          <ul className="m-0 flex list-disc flex-col gap-1.5 pl-4 text-small text-muted-foreground">
            {t.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </section>

        <button
          type="button"
          disabled={retrying}
          data-testid="remote-host-retry"
          onClick={() => void retry()}
          className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 text-body font-medium text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-60 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCwIcon className={cn("size-4", retrying && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
          <span>{retrying ? t.retrying : t.retry}</span>
        </button>
      </main>
    </div>
  );
}
