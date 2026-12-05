import { useQueryClient } from "@tanstack/react-query";
import type { LarkUserDto } from "@suduo/client-contracts";
import { CheckCircle2Icon, ExternalLinkIcon, LogInIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog as Dialog,
  AdaptiveDialogContent as DialogContent,
  AdaptiveDialogDescription as DialogDescription,
  AdaptiveDialogFooter as DialogFooter,
  AdaptiveDialogHeader as DialogHeader,
  AdaptiveDialogTitle as DialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "../../i18n/provider.js";
import { invalidateLarkData } from "./connection.js";
import { useLarkLogin, type LarkLoginPhase } from "./use-lark-login.js";

/** 成功后停这么久再自动关闭（让人看到「已登录为 X」）。 */
const SUCCESS_CLOSE_MS = 1_200;

/** login：首次登录；relogin：登录过期后重新登录；switch：换个账号（旧登录在新登录成功前照常可用）。 */
export type LarkLoginMode = "login" | "relogin" | "switch";

/**
 * 用 Lark 登录的弹窗（需求 11.3 线框；技术设计 K16）：设置里与各处就地登录共用。打开就向本机服务申请授权码，
 * 「打开 Lark 授权页」是唯一的主要按钮（点按时才打开，不会被浏览器当成弹窗拦截；桌面应用经系统浏览器打开），
 * 授权页链接原样使用；显示授权码、倒计时与「只授权你自己刚在 SuDuo 里发起的登录」。成功显示「已登录为 X」后自动关闭并回调
 * onSignedIn（触发登录的地方据此继续原来的操作）；在「已登录为 X」时自己点关闭也一样回调（X7 复核 M2），只回调一次。
 * 拒绝、失效、中断、应用有问题、在别的标签页里被取消都给原因与「重新登录 / 重试」。登录进行中关闭即取消这次登录。
 */
export function LarkLoginDialog({
  open,
  onOpenChange,
  mode = "login",
  onSignedIn,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  mode?: LarkLoginMode;
  onSignedIn?(user: LarkUserDto | null): void;
}) {
  const t = useT();
  const text = t.lark.login;
  const { phase, start, cancel, reset } = useLarkLogin();
  const queryClient = useQueryClient();
  const signedIn = useRef(onSignedIn);
  signedIn.current = onSignedIn;
  const openChange = useRef(onOpenChange);
  openChange.current = onOpenChange;
  /** 已经回调过的那一次成功（自动关闭与手动关闭只回调一次）。 */
  const completed = useRef<LarkLoginPhase | null>(null);

  const finish = (done: Extract<LarkLoginPhase, { kind: "succeeded" }>) => {
    if (completed.current === done) return;
    completed.current = done;
    openChange.current(false);
    signedIn.current?.(done.user);
    // 可能换了账号、拿到了新权限：以 Lark 身份读到的一切整组重读（X7 复核 M3）。放在弹窗关上之后：先重读的话，
    // 读不到时的说明块（里面挂着这个弹窗）会在「已登录为 X」还没看清时就换成内容、把弹窗一起卸掉。
    void invalidateLarkData(queryClient);
  };
  // 登录成功、还没来得及关上就被卸掉（触发登录的那块先换走了）：照样整组重读。
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  useEffect(
    () => () => {
      const last = phaseRef.current;
      if (last.kind === "succeeded" && completed.current !== last) void invalidateLarkData(queryClient);
    },
    [queryClient],
  );

  // 打开就开始；关上就回到初始（下次打开重新开始，或接上进行中的那一次）。
  useEffect(() => {
    if (open) void start(false);
    else reset();
    // start / reset 是稳定的回调；只跟着开关走。
  }, [open]);

  // 成功：停一会儿让人看到结果，再关闭并继续原来的操作。
  useEffect(() => {
    if (phase.kind !== "succeeded") return;
    const done = phase;
    const timer = window.setTimeout(() => finish(done), SUCCESS_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const close = () => {
    // 已经登录成功：关闭就是「好了」，照样接着原来的操作（不等自动关闭）。
    if (phase.kind === "succeeded") {
      finish(phase);
      return;
    }
    if (phase.kind === "pending") void cancel();
    onOpenChange(false);
  };

  const title = mode === "relogin" ? text.reloginTitle : mode === "switch" ? text.switchTitle : text.title;
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent size="sm" data-testid="lark-login-dialog" data-phase={phase.kind}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{text.description}</DialogDescription>
        </DialogHeader>
        <LoginBody phase={phase} mode={mode} onBasicOnly={() => void start(true, true)} />
        <DialogFooter>
          <LoginFooter phase={phase} onClose={close} onRetry={() => void start(false)} onBasicOnly={() => void start(true, true)} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 「重新登录」按钮连同登录弹窗（缺权限时：管理员开通后，用同一个 Lark 账号重新登录一次就拿到新权限；需求 4.1、11.2；X7 复核 M4）。
 * 登录成功后以 Lark 身份读到的内容整组重读，读不到的地方自己换成内容。
 */
export function LarkReloginButton({ variant = "secondary", size = "md" }: { variant?: "primary" | "secondary" | "ghost"; size?: "sm" | "md" }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant={variant} size={size} onClick={() => setOpen(true)} data-testid="lark-relogin-scopes">
        <LogInIcon />
        {t.lark.gate.reloginForScopes}
      </Button>
      <LarkLoginDialog open={open} onOpenChange={setOpen} mode="relogin" />
    </>
  );
}

function LoginBody({ phase, mode, onBasicOnly }: { phase: LarkLoginPhase; mode: LarkLoginMode; onBasicOnly(): void }) {
  const t = useT();
  const text = t.lark.login;
  switch (phase.kind) {
    case "idle":
    case "starting":
      return (
        <p role="status" className="m-0 flex items-center gap-2 text-small text-muted-foreground">
          <Spinner size="sm" />
          {text.starting}
        </p>
      );
    case "pending":
      return <PendingBody login={phase.login} retrying={phase.retrying} mode={mode} onBasicOnly={onBasicOnly} />;
    case "succeeded":
      return (
        <p role="status" className="m-0 flex items-center gap-2 text-body font-medium text-success" data-testid="lark-login-result" data-result="succeeded">
          <CheckCircle2Icon aria-hidden="true" className="size-5" />
          {phase.user === null ? text.succeededUnknown : text.succeeded(phase.user.name)}
        </p>
      );
    default:
      return (
        <Banner tone="warning" data-testid="lark-login-result" data-result={resultKey(phase)}>
          {failureText(phase, t)}
        </Banner>
      );
  }
}

function PendingBody({
  login,
  retrying,
  mode,
  onBasicOnly,
}: {
  login: { userCode: string; verificationUri: string; expiresAt: number };
  retrying: boolean;
  mode: LarkLoginMode;
  onBasicOnly(): void;
}) {
  const t = useT();
  const text = t.lark.login;
  const remaining = useRemaining(login.expiresAt);
  return (
    <div className="flex flex-col gap-4">
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        <Step number={1}>
          <span className="flex-1 text-body text-foreground">{text.step1}</span>
          <Button
            type="button"
            variant="primary"
            data-testid="lark-login-open"
            onClick={() => {
              // 链接原样交给浏览器（K16：不改写）；桌面应用里新窗口一律交给系统浏览器。
              window.open(login.verificationUri, "_blank", "noopener,noreferrer");
            }}
          >
            <ExternalLinkIcon />
            {text.open}
          </Button>
        </Step>
        <Step number={2}>
          <span className="text-body text-foreground">{text.step2}</span>
          <code
            aria-label={text.codeLabel}
            data-testid="lark-login-code"
            className="rounded-md bg-muted px-3 py-1.5 font-mono text-page font-semibold tracking-[0.18em] text-foreground select-all"
          >
            {login.userCode}
          </code>
        </Step>
        <Step number={3}>
          <span className="text-body text-foreground">{text.step3}</span>
        </Step>
      </ol>
      <div className="flex flex-col gap-1.5">
        <p role="status" className="m-0 flex items-center gap-2 text-small text-muted-foreground" data-testid="lark-login-countdown">
          <Spinner size="sm" />
          <span>{text.waiting}</span>
          <span className="tabular-nums">{text.expiresIn(formatCountdown(remaining))}</span>
        </p>
        {retrying ? <p className="m-0 text-caption text-warning" data-testid="lark-login-retrying">{text.retrying}</p> : null}
        {mode === "switch" ? <p className="m-0 text-caption text-muted-foreground">{text.switchHint}</p> : null}
        <p className="m-0 flex items-start gap-1.5 text-caption text-muted-foreground" data-testid="lark-login-phishing">
          <ShieldAlertIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          <span>{text.phishing}</span>
        </p>
        {/* 授权页说应用没开通（可选的评论）权限时的退路：只申请基础权限重新登录（Lark 行评论 D5，独立复核高-1）。 */}
        <p className="m-0 text-caption text-muted-foreground">
          {text.basicOnlyHint}{" "}
          <button
            type="button"
            className="rounded-xs text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onBasicOnly}
            data-testid="lark-login-basic-only"
          >
            {text.basicOnly}
          </button>
        </p>
      </div>
    </div>
  );
}

function Step({ number, children }: { number: number; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-3">
      <span aria-hidden="true" className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-caption font-semibold text-muted-foreground">
        {number}
      </span>
      {children}
    </li>
  );
}

function LoginFooter({ phase, onClose, onRetry, onBasicOnly }: { phase: LarkLoginPhase; onClose(): void; onRetry(): void; onBasicOnly(): void }) {
  const text = useT().lark.login;
  switch (phase.kind) {
    case "idle":
    case "starting":
    case "pending":
      return (
        <Button type="button" variant="secondary" onClick={onClose} data-testid="lark-login-cancel">
          {text.cancel}
        </Button>
      );
    case "succeeded":
      return (
        <Button type="button" variant="secondary" onClick={onClose}>
          {text.close}
        </Button>
      );
    default: {
      const again = phase.kind === "interrupted" || phase.kind === "cancelled" || (phase.kind === "failed" && phase.error === "expired");
      // Lark 那边报了别的错（可能是应用没开通申请的权限）或授权码过期了：也可以只申请基础权限再登录一次。
      const offerBasic = (phase.kind === "failed" && (phase.error === "unknown" || phase.error === "expired")) || phase.kind === "start_failed";
      return (
        <>
          <Button type="button" variant="ghost" onClick={onClose}>
            {text.close}
          </Button>
          {offerBasic ? (
            <Button type="button" variant="secondary" onClick={onBasicOnly} data-testid="lark-login-basic-only-retry">
              {text.basicOnly}
            </Button>
          ) : null}
          <Button type="button" variant="primary" onClick={onRetry} data-testid="lark-login-retry">
            {again ? text.loginAgain : text.retry}
          </Button>
        </>
      );
    }
  }
}

function resultKey(phase: LarkLoginPhase): string {
  if (phase.kind === "failed") return phase.error;
  return phase.kind;
}

function failureText(phase: LarkLoginPhase, t: ReturnType<typeof useT>): string {
  const text = t.lark.login;
  switch (phase.kind) {
    case "failed":
      switch (phase.error) {
        case "denied":
          return text.denied;
        case "expired":
          return text.expired;
        case "app_error": {
          const reason = phase.appErrorReason === null ? null : t.lark.appErrors[phase.appErrorReason];
          return reason === null ? text.unknown(phase.detail ?? text.unknownDetail) : text.appError(reason.title, reason.fix);
        }
        default:
          return text.unknown(phase.detail ?? text.unknownDetail);
      }
    case "interrupted":
      return text.interrupted;
    case "cancelled":
      return text.cancelledElsewhere;
    case "start_failed":
      return text.startFailed(phase.failure.message);
    default:
      return "";
  }
}

/** 倒计时：m:ss（与语言无关）。 */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1_000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes)}:${String(seconds).padStart(2, "0")}`;
}

/** 离失效还剩多久（每秒更新）。 */
function useRemaining(expiresAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return expiresAt - now;
}
