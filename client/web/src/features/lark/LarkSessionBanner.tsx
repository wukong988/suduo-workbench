import { QueryClientContext, useQuery } from "@tanstack/react-query";
import type { EventEnvelope, JsonValue, LarkConnectionKind } from "@suduo/client-contracts";
import { LogInIcon, SettingsIcon } from "lucide-react";
import { useContext, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n/provider.js";
import { larkConnectionQuery } from "./connection.js";
import { LarkLoginDialog } from "./LarkLoginDialog.js";

/** 横幅显示着时，多久重取一次连接状态（在别处登录了，这里很快跟上）。 */
const VISIBLE_REFRESH_MS = 15_000;

/**
 * 这个会话里有没有 Lark 工具因为本机的 Lark 用不了而没做成（本机服务入账时在工具条目上记 `larkUnavailable`，X7 复核 M6）。
 * 纯函数，方便测试。
 */
export function larkUnavailableInEvents(events: readonly EventEnvelope<string, JsonValue>[]): boolean {
  return events.some((event) => {
    if (event.type !== "item.completed") return false;
    const payload = event.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
    const item = payload["item"];
    if (item === null || item === undefined || typeof item !== "object" || Array.isArray(item)) return false;
    return item["type"] === "dynamicToolCall" && typeof item["larkUnavailable"] === "string";
  });
}

/**
 * 会话顶部的「Lark 未登录 · 登录」横幅（需求看板接入 Lark X4；需求 4.6、11.2「会话里的 Lark 工具」列；技术设计 K13）：
 * 只在这个会话真用到 Lark、而本机 Lark 现在用不了时显示（X7 复核 M6，主线程定）——会话里的 Lark 工具调用时返回了「需要设置 /
 * 登录 / 重新登录」，或会话是从 Lark 的一行开的；没打算用 Lark 的人不被打扰。只有一个主要动作：没登录 → 登录、登录过期 → 重新登录
 * （就地弹登录窗口，登录后接着用，不用重开会话）、没设置或应用有问题 → 去设置。
 * 显示着时连接状态回到窗口就重取、并每 15 秒重取（在别的标签页里登录了，这里很快消失）。
 * 会话页的部分外壳与测试不包 QueryClientProvider：没有就不显示。
 */
export function LarkSessionBanner({
  external,
  toolUnavailable,
  onNavigate,
}: {
  /** 会话是从 Lark 的一行开的（需求卡来自 Lark）。 */
  external: boolean;
  /** 这个会话里有 Lark 工具因为 Lark 用不了而没做成（见 larkUnavailableInEvents）。 */
  toolUnavailable: boolean;
  onNavigate(path: string): void;
}) {
  const client = useContext(QueryClientContext);
  if (client === undefined || (!external && !toolUnavailable)) return null;
  return <LarkSessionBannerBody onNavigate={onNavigate} />;
}

function LarkSessionBannerBody({ onNavigate }: { onNavigate(path: string): void }) {
  const t = useT();
  const text = t.larkBoard.session.banner;
  const connection = useQuery({
    ...larkConnectionQuery,
    refetchOnWindowFocus: "always",
    refetchInterval: (query) => (query.state.data === undefined || query.state.data.kind === "signed_in" ? false : VISIBLE_REFRESH_MS),
  });
  const [loginOpen, setLoginOpen] = useState(false);
  const kind: LarkConnectionKind | undefined = connection.data?.kind;
  const [mode, setMode] = useState<"login" | "relogin">("login");
  const show = kind !== undefined && kind !== "signed_in";
  const canLogIn = kind === "signed_out" || kind === "needs_relogin";
  const message = kind === "signed_out" ? text.signedOut : kind === "needs_relogin" ? text.relogin : kind === "no_app" ? text.setup : text.appError;
  return (
    <>
      {show ? (
        <Banner
          tone="warning"
          className="mx-auto mb-2 w-full max-w-[760px]"
          data-testid="lark-session-banner"
          data-state={kind}
          actions={
            canLogIn ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setMode(kind === "needs_relogin" ? "relogin" : "login");
                  setLoginOpen(true);
                }}
                data-testid="lark-session-banner-login"
              >
                <LogInIcon />
                {kind === "needs_relogin" ? text.relogIn : text.signIn}
              </Button>
            ) : (
              <Button size="sm" variant="primary" onClick={() => onNavigate("/settings/lark")} data-testid="lark-session-banner-setup">
                <SettingsIcon />
                {text.goSetup}
              </Button>
            )
          }
        >
          {message}
        </Banner>
      ) : null}
      {/* 弹窗固定挂在这个位置：登录成功后横幅消失，弹窗还要显示「已登录为 X」再自己关掉。 */}
      <LarkLoginDialog open={loginOpen} onOpenChange={setLoginOpen} mode={mode} />
    </>
  );
}
