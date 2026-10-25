import { useQueryClient } from "@tanstack/react-query";
import { requestProjectAction } from "../../../app/shell/shell-actions.js";
import { Link } from "@tanstack/react-router";
import type { LarkSite } from "@suduo/client-contracts";
import { AlertTriangleIcon, ExternalLinkIcon, InboxIcon, KeyRoundIcon, LockKeyholeIcon, SearchXIcon, SettingsIcon } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { larkKeys, useLarkConnection } from "../connection.js";
import { LarkReloginButton } from "../LarkLoginDialog.js";

/** 这些错误说明本机的 Lark 连接状态变了（没设置、没登录、登录过期、应用有问题）：重取连接状态，交给 LarkGate 显示。 */
export const LARK_CONNECTION_CODES: ReadonlySet<string> = new Set(["LARK_NOT_CONFIGURED", "LARK_NOT_LOGGED_IN", "LARK_NEEDS_RELOGIN", "LARK_APP_ERROR"]);

/** 整块的说明：图标、标题、一句话、一个主要动作（需求 11.2：每个状态一个主要动作）。 */
export function LarkStateBlock({
  icon,
  title,
  description,
  action,
  className,
  state,
}: {
  icon: ReactNode;
  title: string;
  description?: string | null;
  action?: ReactNode;
  className?: string;
  /** 哪一种说明（测试与端到端按它定位）。 */
  state: "permission" | "scope" | "not-found" | "site" | "no-board" | "empty";
}) {
  return (
    <section className={cn("flex flex-col items-center justify-center gap-3 px-6 py-12 text-center", className)} data-testid="lark-state" data-lark-state={state}>
      <span aria-hidden="true" className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-5">
        {icon}
      </span>
      <h2 className="m-0 text-section font-semibold text-foreground">{title}</h2>
      {description === undefined || description === null ? null : <p className="m-0 max-w-[460px] text-small text-muted-foreground">{description}</p>}
      {action}
    </section>
  );
}

export function OpenInLarkButton({ url, variant = "primary", size = "md" }: { url: string; variant?: "primary" | "secondary"; size?: "sm" | "md" }) {
  const t = useT();
  return (
    <Button asChild variant={variant} size={size} data-testid="lark-open">
      <a href={url} target="_blank" rel="noreferrer noopener">
        <ExternalLinkIcon />
        {t.larkBoard.page.openInLark}
      </a>
    </Button>
  );
}

/**
 * 读 Lark 失败时的说明（需求 11.2「Lark 看板 / 详情」列）：没有表 / 行的权限 → 说明 +「在 Lark 打开」（去申请）；
 * 找不到 → 说明；站点不同 → 说明 +「去设置」；项目没接看板 → 说明；连接状态类 → 重取连接状态（LarkGate 接手）；
 * 其余（连不上、限流、Lark 的其他错误）→ 原因 + 重试。
 */
export function LarkFailureState({
  error,
  scope,
  openUrl,
  busy,
  onRetry,
}: {
  error: unknown;
  scope: "board" | "record";
  /** 「在 Lark 打开」的去处（表或这一行）；没有时不给这个动作。 */
  openUrl: string | null;
  busy: boolean;
  onRetry(): void;
}) {
  const t = useT();
  const text = t.larkBoard;
  const queryClient = useQueryClient();
  const connection = useLarkConnection();
  const failure = classifyFailure(error);
  const code = failure.code ?? "";
  useEffect(() => {
    if (LARK_CONNECTION_CODES.has(code)) void queryClient.invalidateQueries({ queryKey: larkKeys.connection });
  }, [code, queryClient]);

  if (code === "LARK_PERMISSION" && failure.details?.["reason"] === "scope") {
    // 应用没开通 / 你没授予所需权限：去开发者后台开通，管理员开通后重新登录（与「对这张表没有权限」分开说）。
    const consoleUrl = connection.data?.app?.consoleUrl ?? null;
    return (
      <LarkStateBlock
        state="scope"
        icon={<KeyRoundIcon />}
        title={text.states.scopeTitle}
        description={failure.message}
        action={
          // 主要动作是去开发者后台开通；开通后用同一个账号「重新登录」就拿到新权限（X7 复核 M4）。
          <div className="flex flex-wrap items-center justify-center gap-2">
            {consoleUrl === null ? null : (
              <Button asChild variant="primary">
                <a href={consoleUrl} target="_blank" rel="noreferrer noopener">
                  <ExternalLinkIcon />
                  {t.lark.gate.openConsole}
                </a>
              </Button>
            )}
            <LarkReloginButton variant={consoleUrl === null ? "primary" : "secondary"} />
          </div>
        }
      />
    );
  }
  if (code === "LARK_PERMISSION") {
    return (
      <LarkStateBlock
        state="permission"
        icon={<LockKeyholeIcon />}
        title={scope === "board" ? text.states.permissionTitle : text.peek.permissionTitle}
        description={text.states.permissionDescription}
        // 速览 / 详情的底部已经有「在 Lark 打开」，这里只在看板上给。
        action={openUrl === null || scope === "record" ? undefined : <OpenInLarkButton url={openUrl} />}
      />
    );
  }
  if (code === "LARK_NOT_FOUND") {
    return (
      <LarkStateBlock
        state="not-found"
        icon={<SearchXIcon />}
        title={scope === "board" ? text.states.notFoundTitle : text.peek.notFoundTitle}
        description={scope === "board" ? text.states.notFoundDescription : text.peek.notFoundDescription}
        action={
          scope === "board" ? (
            <Button variant="primary" onClick={() => requestProjectAction("manage", { tab: "board" })}>
              <SettingsIcon />
              {t.requirements.page.projectSettings}
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (code === "LARK_SITE_MISMATCH") {
    const details = failure.details ?? {};
    const site = (key: string) => {
      const value = details[key];
      return value === "lark" || value === "feishu" ? t.lark.sites[value as LarkSite] : "";
    };
    return (
      <LarkStateBlock
        state="site"
        icon={<AlertTriangleIcon className="text-warning" />}
        title={text.states.siteMismatchTitle}
        description={site("linkSite") === "" ? failure.message : text.states.siteMismatchDescription(site("linkSite"), site("appSite"))}
        action={
          <Button asChild variant="primary">
            <Link to="/settings/$section" params={{ section: "lark" }}>
              <SettingsIcon />
              {text.states.goSettings}
            </Link>
          </Button>
        }
      />
    );
  }
  if (code === "LARK_BOARD_NOT_CONFIGURED") {
    return <LarkStateBlock state="no-board" icon={<InboxIcon />} title={text.states.noBoardTitle} description={text.states.noBoardDescription} />;
  }
  return (
    <RegionError
      kind={failure.kind}
      message={scope === "board" ? text.states.loadFailed(failure.message) : text.peek.loadFailed(failure.message)}
      busy={busy}
      onRetry={onRetry}
    />
  );
}
