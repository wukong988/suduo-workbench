import { Link } from "@tanstack/react-router";
import type { LarkAppErrorReason, LarkConnectionDto, LarkReloginReason, LarkScope, LarkUserDto } from "@suduo/client-contracts";
import { AlertTriangleIcon, ExternalLinkIcon, FeatherIcon, LogInIcon, SettingsIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n/provider.js";
import { LarkLoginDialog, type LarkLoginMode } from "./LarkLoginDialog.js";

/**
 * 用到 Lark 的地方按什么用途包 LarkGate（需求 11.2 的各列）：board 是 Lark 看板，detail 是一行的速览 / 详情（X3），connect 是项目接入，
 * write 是提案卡与写入，docs 是读文档，generic 是其余。用途决定空态的标题与「缺哪些权限算相关」。
 */
export type LarkGatePurpose = "board" | "detail" | "connect" | "write" | "docs" | "generic";

/** 各用途相关的权限（缺了只告知、不阻止，R24）。最小细分集合实测后随 REQUIRED_LARK_SCOPES 一起改。 */
const PURPOSE_SCOPES: Readonly<Record<LarkGatePurpose, readonly LarkScope[]>> = {
  board: ["bitable:app"],
  detail: ["bitable:app"],
  connect: ["bitable:app"],
  write: ["bitable:app"],
  docs: ["docx:document:readonly", "wiki:wiki:readonly"],
  generic: [],
};

export type LarkGateState =
  | { kind: "loading" }
  /** 可以用；missing 是这个用途相关、但没授予的权限（只提示）。 */
  | { kind: "ready"; missing: LarkScope[] }
  | { kind: "setup" }
  | { kind: "login" }
  | { kind: "relogin"; reason: LarkReloginReason | null; user: LarkUserDto | null }
  | { kind: "app_error"; reason: LarkAppErrorReason | null };

/** 按连接状态与用途推出该显示什么（需求 11.2）。纯函数，方便测试。 */
export function larkGateState(connection: LarkConnectionDto | undefined, purpose: LarkGatePurpose): LarkGateState {
  if (connection === undefined) return { kind: "loading" };
  switch (connection.kind) {
    case "no_app":
      return { kind: "setup" };
    case "signed_out":
      return { kind: "login" };
    case "needs_relogin":
      return { kind: "relogin", reason: (connection.reason as LarkReloginReason | null) ?? null, user: connection.user };
    case "app_error":
      return { kind: "app_error", reason: (connection.reason as LarkAppErrorReason | null) ?? null };
    case "signed_in":
      return { kind: "ready", missing: PURPOSE_SCOPES[purpose].filter((scope) => connection.missingScopes.includes(scope)) };
  }
}

/**
 * 按 Lark 连接状态包住用到 Lark 的内容（需求 11.2；技术设计第八节 LarkGate）：没设置 → 去设置；没登录 → 用 Lark 登录（就地弹窗）；
 * 需要重新登录 → 重新登录；应用有问题 → 原因 + 去设置；已登录 → 显示内容（缺相关权限时上面一行提示，不阻止）。
 * 每个空态只有一个主要动作。登录成功后连接查询重取，这里自动换成内容，触发处据 onSignedIn 继续原来的操作。
 * variant：block 是整块空态（看板、详情）；inline 是一行（提案卡底部、对话框顶部）。
 */
export function LarkGate({
  connection,
  purpose = "generic",
  variant = "block",
  onSignedIn,
  children,
  className,
}: {
  connection: LarkConnectionDto | undefined;
  purpose?: LarkGatePurpose;
  variant?: "block" | "inline";
  onSignedIn?(user: LarkUserDto | null): void;
  children: ReactNode;
  className?: string;
}) {
  const [loginMode, setLoginMode] = useState<LarkLoginMode | null>(null);
  const state = larkGateState(connection, purpose);
  return (
    <>
      <GateBody state={state} connection={connection} purpose={purpose} variant={variant} onLogin={setLoginMode} className={className}>
        {children}
      </GateBody>
      {/* 弹窗固定挂在这个位置（不随状态换分支而重挂）：登录成功后这里换成内容时，弹窗还要显示「已登录为 X」、自己关掉并回调 onSignedIn。 */}
      <LarkLoginDialog
        open={loginMode !== null}
        onOpenChange={(open) => {
          if (!open) setLoginMode(null);
        }}
        mode={loginMode ?? "login"}
        {...(onSignedIn === undefined ? {} : { onSignedIn })}
      />
    </>
  );
}

function GateBody({
  state,
  connection,
  purpose,
  variant,
  onLogin,
  className,
  children,
}: {
  state: LarkGateState;
  connection: LarkConnectionDto | undefined;
  purpose: LarkGatePurpose;
  variant: "block" | "inline";
  onLogin(mode: LarkLoginMode): void;
  className: string | undefined;
  children: ReactNode;
}) {
  const t = useT();
  const text = t.lark.gate;

  if (state.kind === "ready") {
    if (state.missing.length === 0) return <>{children}</>;
    const labels = state.missing.map((scope) => t.lark.scopes[scope].label).join(t.lark.listSeparator);
    return (
      <>
        <Banner
          tone="warning"
          className={cn(variant === "block" && "mb-3", className)}
          data-testid="lark-gate-missing"
          actions={
            <>
              {connection?.app == null ? null : (
                <Button size="sm" variant="ghost" asChild>
                  <a href={connection.app.consoleUrl} target="_blank" rel="noreferrer noopener">
                    {text.openConsole}
                    <ExternalLinkIcon />
                  </a>
                </Button>
              )}
              {/* 管理员开通后，用同一个账号重新登录一次就拿到新权限（需求 4.1、11.2「缺少权限」；X7 复核 M4）。 */}
              <Button size="sm" variant="ghost" type="button" onClick={() => onLogin("relogin")} data-testid="lark-relogin-scopes">
                <LogInIcon />
                {text.reloginForScopes}
              </Button>
            </>
          }
        >
          {text.missing(labels)}
        </Banner>
        {children}
      </>
    );
  }

  if (state.kind === "loading") {
    return (
      <p role="status" className={cn("m-0 flex items-center gap-2 text-small text-muted-foreground", variant === "block" && "justify-center py-10", className)}>
        <Spinner size="sm" />
        {text.loading}
      </p>
    );
  }

  const settingsLink = (
    <Button size={variant === "inline" ? "sm" : "md"} variant="primary" asChild data-testid="lark-gate-action">
      <Link to="/settings/$section" params={{ section: "lark" }}>
        <SettingsIcon />
        {text.goSetup}
      </Link>
    </Button>
  );
  const loginButton = (mode: LarkLoginMode, label: string) => (
    <Button size={variant === "inline" ? "sm" : "md"} variant="primary" type="button" onClick={() => onLogin(mode)} data-testid="lark-gate-action">
      <LogInIcon />
      {label}
    </Button>
  );

  let title: string;
  let description: string | null;
  let action: ReactNode;
  switch (state.kind) {
    case "setup":
      title = text.setupTitle[purpose];
      description = text.setupDescription;
      action = settingsLink;
      break;
    case "login":
      title = text.loginTitle[purpose];
      description = text.loginDescription;
      action = loginButton("login", text.signIn);
      break;
    case "relogin":
      title = text.reloginTitle[purpose];
      description = state.reason === null ? null : t.lark.settings.account.reloginReason(t.lark.reloginReasons[state.reason]);
      action = loginButton("relogin", text.reloginAction);
      break;
    case "app_error": {
      const reason = state.reason === null ? null : t.lark.appErrors[state.reason];
      title = reason === null ? text.appErrorTitle : t.lark.settings.appErrorTitle(reason.title);
      description = reason?.fix ?? null;
      action = settingsLink;
      break;
    }
  }

  if (variant === "inline") {
    return (
      <div className={cn("flex flex-wrap items-center gap-2.5 text-small", className)} data-testid="lark-gate" data-state={state.kind}>
        {state.kind === "app_error" ? <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0 text-warning" /> : null}
        <span className="min-w-0 flex-1 text-muted-foreground" title={description ?? undefined}>
          {title}
        </span>
        {action}
      </div>
    );
  }
  return (
    <section className={cn("flex flex-col items-center justify-center gap-3 px-6 py-12 text-center", className)} data-testid="lark-gate" data-state={state.kind}>
      <span aria-hidden="true" className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {state.kind === "app_error" ? <AlertTriangleIcon className="size-5 text-warning" /> : <FeatherIcon className="size-5" />}
      </span>
      <h2 className="m-0 text-section font-semibold text-foreground">{title}</h2>
      {description === null ? null : <p className="m-0 max-w-[460px] text-small text-muted-foreground">{description}</p>}
      {action}
    </section>
  );
}
