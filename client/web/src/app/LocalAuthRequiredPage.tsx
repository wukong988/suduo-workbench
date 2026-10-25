import { desktopBridge } from "../desktop/bridge.js";
import { useT } from "../i18n/provider.js";

/**
 * 本机接口凭口令（ADR-0026）：页面没带会话 Cookie（直接打开地址、书签、本机服务重启过）时整页显示这里，
 * 写明两种打开方式。不依赖路由与共享组件：这时任何接口都调不动。
 */
export function LocalAuthRequiredPage() {
  const t = useT().setup.localAuth;
  const bridge = desktopBridge();
  const reopen = bridge?.reopen === undefined ? null : () => bridge.reopen?.();
  return (
    <div className="grid h-full w-full place-items-center overflow-auto bg-background p-6 text-foreground" data-testid="local-auth-required">
      <main className="w-[560px] max-w-full rounded-lg border border-border bg-card p-8 shadow-overlay" aria-labelledby="local-auth-title">
        <h1 id="local-auth-title" className="m-0 mb-2 text-page font-semibold">
          {t.title}
        </h1>
        <p className="m-0 mb-5 text-body text-muted-foreground">{t.body}</p>
        <section className="mb-4">
          <h2 className="m-0 mb-1 text-body font-semibold">{t.desktopTitle}</h2>
          <p className="m-0 text-small text-muted-foreground">{t.desktopBody}</p>
        </section>
        <section className="mb-5">
          <h2 className="m-0 mb-1 text-body font-semibold">{t.sourceTitle}</h2>
          <p className="m-0 mb-2 text-small text-muted-foreground">{t.sourceBody}</p>
          <pre className="m-0 rounded-md border border-border bg-muted px-3 py-2 font-mono text-small text-foreground">
            <code>pnpm start</code>
          </pre>
        </section>
        <p className="m-0 mb-3 text-small text-subtle-foreground">{t.addressHint}</p>
        <button
          type="button"
          className="h-8 rounded-md border border-border-strong bg-card px-3 text-small font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
          onClick={() => {
            // 桌面应用的窗口：让外壳重新换启动码再打开（重新加载本身不带口令）；浏览器里只是重新加载（从启动入口打开过才进得去）。
            if (reopen !== null) reopen();
            else window.location.reload();
          }}
        >
          {reopen !== null ? t.reopen : t.reload}
        </button>
      </main>
    </div>
  );
}
