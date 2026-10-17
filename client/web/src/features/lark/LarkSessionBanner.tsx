import { QueryClientContext, useQuery } from "@tanstack/react-query";
import type { LarkConnectionKind } from "@suduo/client-contracts";
import { LogInIcon, SettingsIcon } from "lucide-react";
import { useContext, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useT } from "../../i18n/provider.js";
import { externalBoardConfigQuery } from "./board/queries.js";
import { larkConnectionQuery } from "./connection.js";
import { LarkLoginDialog } from "./LarkLoginDialog.js";

/**
 * 会话顶部的「Lark 未登录 · 登录」横幅（需求看板接入 Lark X4；需求 4.6、11.2「会话里的 Lark 工具」列；技术设计 K13）：
 * 会话挂着 Lark 工具（建会话时定下：从 Lark 行开的会话，或当时项目接了 Lark 看板）而本机 Lark 现在用不了时显示，只有一个主要动作——
 * 没登录 → 登录、登录过期 → 重新登录（就地弹登录窗口，登录后接着用，不用重开会话）、没设置或应用有问题 → 去设置。
 * 会话页的部分外壳与测试不包 QueryClientProvider：没有就不显示。
 */
export function LarkSessionBanner({
  remoteProjectId,
  larkTools,
  onNavigate,
}: {
  remoteProjectId: string;
  /**
   * 这个会话挂没挂 Lark 工具（建会话时定下，会话上下文里给）：true / false 照办；不知道（旧会话）时看项目现在有没有接 Lark 看板。
   */
  larkTools: boolean | undefined;
  onNavigate(path: string): void;
}) {
  const client = useContext(QueryClientContext);
  if (client === undefined || larkTools === false) return null;
  return <LarkSessionBannerBody remoteProjectId={remoteProjectId} known={larkTools === true} onNavigate={onNavigate} />;
}

function LarkSessionBannerBody({ remoteProjectId, known, onNavigate }: { remoteProjectId: string; known: boolean; onNavigate(path: string): void }) {
  const t = useT();
  const text = t.larkBoard.session.banner;
  const connection = useQuery(larkConnectionQuery);
  const board = useQuery({ ...externalBoardConfigQuery(remoteProjectId), enabled: !known });
  const [loginOpen, setLoginOpen] = useState(false);
  const kind: LarkConnectionKind | undefined = connection.data?.kind;
  const [mode, setMode] = useState<"login" | "relogin">("login");
  const mounted = known || board.data?.board != null;
  const show = kind !== undefined && kind !== "signed_in" && mounted;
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
