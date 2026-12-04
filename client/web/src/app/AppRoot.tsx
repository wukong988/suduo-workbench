import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { useState, useSyncExternalStore } from "react";
import { isRemoteHostUnavailable, subscribeRemoteHostUnavailable } from "../api/connectivity.js";
import { isLocalAuthRequired, subscribeLocalAuth } from "../api/local-auth.js";
import { DeferredLocaleNotice } from "../i18n/DeferredLocaleNotice.js";
import { LocaleBoundary } from "../i18n/provider.js";
import { LocalAuthRequiredPage } from "./LocalAuthRequiredPage.js";
import { isRemote } from "./remote.js";
import { RemoteHostUnavailablePage } from "./RemoteHostUnavailablePage.js";
import { RemotePairingRequiredPage } from "./RemotePairingRequiredPage.js";
import { createQueryClient } from "./queries.js";
import { createAppRouter } from "./router.js";

/** 应用根：服务端状态（TanStack Query）+ 界面语言 + 路由（TanStack Router）。 */
export function AppRoot({ queryClient: providedClient }: { queryClient?: QueryClient } = {}) {
  const [queryClient] = useState(() => providedClient ?? createQueryClient());
  const [router] = useState(() => createAppRouter(queryClient));
  // 本机接口要口令（ADR-0026）：任何请求回了 LOCAL_AUTH_REQUIRED，整页换成「请从 SuDuo 启动入口打开」。
  const localAuthRequired = useSyncExternalStore(subscribeLocalAuth, isLocalAuthRequired, isLocalAuthRequired);
  // 远程访问下 Cloudflare 源站不可达（手机端适配 §2.8）：整页换成「Mac 上的 SuDuo 连不上」。
  const remoteHostUnavailable = useSyncExternalStore(
    subscribeRemoteHostUnavailable,
    isRemoteHostUnavailable,
    isRemoteHostUnavailable,
  );

  let content;
  if (localAuthRequired) {
    content = isRemote() ? <RemotePairingRequiredPage /> : <LocalAuthRequiredPage />;
  } else if (remoteHostUnavailable) {
    content = <RemoteHostUnavailablePage />;
  } else {
    content = <RouterProvider router={router} />;
  }

  return (
    <QueryClientProvider client={queryClient}>
      <LocaleBoundary>
        {content}
        {/* 别的标签页改了语言、这里还在等时的提示（i18n/locale.ts）。 */}
        <DeferredLocaleNotice />
      </LocaleBoundary>
    </QueryClientProvider>
  );
}
