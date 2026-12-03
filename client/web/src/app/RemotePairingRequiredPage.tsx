import { useT } from "../i18n/provider.js";

/**
 * 远程访问未配对：经远程域名访问、接口回 401 LOCAL_AUTH_REQUIRED 时整页显示这里，
 * 提示去 Mac 上 SuDuo 的「设置 → 远程访问」配对。不依赖路由与共享组件：这时任何接口都调不动。
 */
export function RemotePairingRequiredPage() {
  const t = useT().setup.remotePairing;
  return (
    <div className="grid h-full w-full place-items-center overflow-auto bg-background p-6 text-foreground" data-testid="remote-pairing-required">
      <main className="w-[560px] max-w-full rounded-lg border border-border bg-card p-8 shadow-overlay" aria-labelledby="remote-pairing-title">
        <h1 id="remote-pairing-title" className="m-0 mb-2 text-page font-semibold">
          {t.title}
        </h1>
        <p className="m-0 mb-5 text-body text-muted-foreground">{t.body}</p>
        <button
          type="button"
          className="h-8 rounded-md border border-border-strong bg-card px-3 text-small font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
          onClick={() => window.location.reload()}
        >
          {t.reload}
        </button>
      </main>
    </div>
  );
}
