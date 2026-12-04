import { useQueryClient } from "@tanstack/react-query";
import { LARK_SCOPES, type LarkConnectionDto, type LarkScope, type LarkSite, type PutLarkAppRequest } from "@suduo/client-contracts";
import { CheckIcon, CircleAlertIcon, CopyIcon, ExternalLinkIcon, LogInIcon, LogOutIcon, PencilIcon, RefreshCwIcon, Trash2Icon, UserRoundIcon } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { api } from "../../../api/client.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { ConfirmDialog, FormDialog, InlineError, RegionError } from "../../../feedback/components/index.js";
import { reportFailure } from "../../../feedback/report.js";
import type { Failure } from "../../../feedback/types.js";
import { useT } from "../../../i18n/provider.js";
import { formatDate } from "../../../ui/format.js";
import { showMessage } from "../../../ui/message.js";
import { invalidateLarkData, larkConsoleHome, larkKeys, missingRequiredScopes, scopeChecklist, useLarkConnection } from "../../lark/connection.js";
import { LarkLoginDialog, type LarkLoginMode } from "../../lark/LarkLoginDialog.js";
import { SecretInput } from "../components/SecretInput.js";
import { SectionSkeleton, SettingsBlock, SettingsRow, SettingsSection, StatusPill } from "../components/kit.js";

/**
 * 设置 › 能力 › Lark（需求看板接入 Lark X2；需求 4.1、11.2、11.3 线框、F1 / F6 / F7；技术设计 4.0）：
 * 没设置应用时是三步引导（开通权限清单可复制 → 填应用 → 保存后登录）；设置后是账号、权限、应用三行。
 * 每种状态只有一个主要动作：未登录「用 Lark 登录」、需要重新登录「重新登录」、应用有问题按原因「修改」或「打开开发者后台」。
 * App Secret 只写不回显（ADR-0018）；缺权限只告知、不阻止（R24）。
 */
export function LarkSection() {
  const t = useT();
  const text = t.lark.settings;
  const queryClient = useQueryClient();
  const connection = useLarkConnection();
  const [loginMode, setLoginMode] = useState<LarkLoginMode | null>(null);
  const [editing, setEditing] = useState(false);
  const data = connection.data;

  // 退出、删除或改了应用：以 Lark 身份读到的一切整组重读（X7 复核 M3），不只是连接状态。
  const refresh = () => void invalidateLarkData(queryClient);
  const saved = (next: LarkConnectionDto) => {
    queryClient.setQueryData(larkKeys.connection, next);
    void invalidateLarkData(queryClient);
  };

  let content: ReactNode;
  if (connection.isPending) {
    content = <SectionSkeleton rows={3} label={text.loading} />;
  } else if (data === undefined) {
    const failure = classifyFailure(connection.error);
    content = <RegionError kind={failure.kind} message={text.loadFailed(failure.message)} onRetry={() => void connection.refetch()} busy={connection.isFetching} />;
  } else if (data.kind === "no_app") {
    content = (
      <SetupGuide
        connection={data}
        onSaved={(next) => {
          saved(next);
          // 三步引导的第 ③ 步：保存后直接用 Lark 登录（F1）。
          if (next.kind === "signed_out") setLoginMode("login");
        }}
      />
    );
  } else {
    content = (
      <>
        <AccountRow connection={data} onLogin={setLoginMode} onEdit={() => setEditing(true)} onChanged={refresh} />
        <PermissionsRow connection={data} onLogin={setLoginMode} />
        <AppRow connection={data} onEdit={() => setEditing(true)} onChanged={refresh} />
      </>
    );
  }

  return (
    <SettingsSection id="lark" description={text.description} badge={data === undefined ? undefined : <StatusBadge connection={data} />}>
      <div className="flex flex-col gap-2">
        {data?.proxyNote === "socks_unsupported" ? (
          <Banner tone="info" data-testid="lark-proxy-note">
            {text.proxySocks}
          </Banner>
        ) : null}
        {data?.saveFailed === true ? (
          <Banner tone="warning" data-testid="lark-save-failed">
            {text.saveFailed}
          </Banner>
        ) : null}
        {data?.pendingLogin != null && loginMode === null && data.kind !== "no_app" ? (
          <Banner
            tone="pending"
            data-testid="lark-pending-login"
            actions={
              <Button size="sm" variant="ghost" type="button" onClick={() => setLoginMode(data.kind === "signed_in" ? "switch" : "login")}>
                {text.account.continuePending}
              </Button>
            }
          >
            {text.account.pending}
          </Banner>
        ) : null}
      </div>
      {content}
      <LarkLoginDialog
        open={loginMode !== null}
        onOpenChange={(open) => {
          if (!open) setLoginMode(null);
        }}
        mode={loginMode ?? "login"}
      />
      {data !== undefined && data.app !== null ? (
        <EditAppDialog
          open={editing}
          onOpenChange={setEditing}
          connection={data}
          onSaved={saved}
        />
      ) : null}
    </SettingsSection>
  );
}

function StatusBadge({ connection }: { connection: LarkConnectionDto }) {
  const text = useT().lark.settings.status;
  switch (connection.kind) {
    case "no_app":
    case "signed_out":
      return <StatusPill tone="neutral">{text[connection.kind]}</StatusPill>;
    case "signed_in":
      return <StatusPill tone={missingRequiredScopes(connection).length > 0 ? "warning" : "success"}>{text.signed_in}</StatusPill>;
    case "needs_relogin":
      return <StatusPill tone="warning">{text.needs_relogin}</StatusPill>;
    case "app_error":
      return <StatusPill tone="danger">{text.app_error}</StatusPill>;
  }
}

// ── 没设置应用：三步引导 ──────────────────────────────────────────────────────

function SetupGuide({ connection, onSaved }: { connection: LarkConnectionDto; onSaved(next: LarkConnectionDto): void }) {
  const t = useT();
  const text = t.lark.settings;
  const form = useAppForm(connection);
  const site = form.site;
  return (
    <SettingsBlock id="lark-setup" title={text.setup.title} description={text.setup.intro} data-testid="lark-setup">
      {connection.app !== null && !connection.app.secretSet ? (
        <Banner tone="warning" className="mt-3" data-testid="lark-secret-missing">
          {text.form.secretMissing}
        </Banner>
      ) : null}
      <SettingsRow anchor="lark-permissions" title={text.setup.scopesTitle} description={text.setup.scopesDescription}>
        <ScopeList />
        <div className="flex flex-wrap items-center gap-2">
          <CopyScopesButton />
          <Button size="sm" variant="ghost" asChild>
            <a href={connection.app?.consoleUrl ?? larkConsoleHome(site)} target="_blank" rel="noreferrer noopener">
              {text.setup.openConsole}
              <ExternalLinkIcon />
            </a>
          </Button>
        </div>
      </SettingsRow>
      <SettingsRow anchor="lark-app" aliases={["lark-account"]} title={text.setup.appTitle} description={text.setup.appDescription}>
        <AppFields form={form} />
      </SettingsRow>
      <SettingsRow anchor="lark-save" title={text.setup.saveTitle} description={text.setup.saveDescription}>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="primary" loading={form.saving} onClick={() => void form.submit().then((next) => next !== null && onSaved(next))} data-testid="lark-app-save">
            {text.form.save}
          </Button>
          <span className="text-caption text-muted-foreground">{text.setup.noCallback}</span>
        </div>
        {form.failure === null ? null : <InlineError kind={form.failure.kind}>{form.failure.message}</InlineError>}
      </SettingsRow>
    </SettingsBlock>
  );
}

function ScopeList({ connection }: { connection?: LarkConnectionDto }) {
  const t = useT();
  const text = t.lark.settings.permissions;
  const showStatus = connection !== undefined && connection.kind === "signed_in";
  return (
    <ul aria-label={text.listLabel} className="m-0 flex list-none flex-col gap-1.5 p-0" data-testid="lark-scopes">
      {LARK_SCOPES.map((scope) => {
        const missing = showStatus && connection.missingScopes.includes(scope);
        return (
          <li key={scope} className="flex flex-col gap-0.5" data-scope={scope} data-missing={showStatus ? String(missing) : undefined}>
            <span className="flex flex-wrap items-center gap-2 text-small text-foreground">
              {showStatus ? (
                missing ? (
                  <CircleAlertIcon aria-label={text.missing} className="size-4 shrink-0 text-warning" />
                ) : (
                  <CheckIcon aria-label={text.granted} className="size-4 shrink-0 text-success" />
                )
              ) : null}
              <span>{t.lark.scopes[scope].label}</span>
              <code className="break-all font-mono text-caption text-subtle-foreground">{scope}</code>
            </span>
            {missing ? <span className="pl-6 text-caption text-muted-foreground">{t.lark.scopes[scope].impact}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

function CopyScopesButton({ scopes = LARK_SCOPES }: { scopes?: readonly LarkScope[] }) {
  const t = useT();
  const text = t.lark.settings.setup;
  return (
    <Button
      size="sm"
      variant="secondary"
      type="button"
      data-testid="lark-copy-scopes"
      onClick={() => {
        void navigator.clipboard
          .writeText(scopeChecklist(scopes, t))
          .then(() => showMessage(text.copied, "success"))
          .catch(() => showMessage(text.copyFailed, "warning"));
      }}
    >
      <CopyIcon />
      {text.copyScopes}
    </Button>
  );
}

// ── 设置应用后：账号、权限、应用 ─────────────────────────────────────────────

function AccountRow({
  connection,
  onLogin,
  onEdit,
  onChanged,
}: {
  connection: LarkConnectionDto;
  onLogin(mode: LarkLoginMode): void;
  onEdit(): void;
  onChanged(): void;
}) {
  const t = useT();
  const text = t.lark.settings;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const signOut = async () => {
    setBusy(true);
    try {
      const result = await api.larkLogout();
      if (result.revoked) showMessage(text.account.signedOutToast, "success");
      else showMessage(text.account.revokeFailed, "warning");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failures.signOut });
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const site = connection.app === null ? "" : t.lark.sites[connection.app.site];

  let body: ReactNode;
  switch (connection.kind) {
    case "signed_in":
      body = (
        <div className="flex flex-col gap-3" data-testid="lark-account">
          <Identity connection={connection} site={site} />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" type="button" onClick={() => onLogin("switch")} data-testid="lark-switch">
              <RefreshCwIcon />
              {text.account.switch}
            </Button>
            <Button size="sm" variant="secondary" type="button" loading={busy} onClick={() => setConfirming(true)} data-testid="lark-sign-out">
              <LogOutIcon />
              {text.account.signOut}
            </Button>
          </div>
        </div>
      );
      break;
    case "signed_out":
      body = (
        <div className="flex flex-wrap items-center gap-3" data-testid="lark-account">
          <Button type="button" variant="primary" onClick={() => onLogin("login")} data-testid="lark-sign-in">
            <LogInIcon />
            {text.account.signIn}
          </Button>
        </div>
      );
      break;
    case "needs_relogin": {
      const reason = connection.reason !== null && connection.reason in t.lark.reloginReasons ? t.lark.reloginReasons[connection.reason as keyof typeof t.lark.reloginReasons] : null;
      body = (
        <div className="flex flex-col gap-3" data-testid="lark-account">
          <Banner tone="warning" title={text.account.reloginTitle} data-testid="lark-relogin-banner">
            {[connection.user === null ? null : text.account.lastAccount(connection.user.name), reason === null ? null : text.account.reloginReason(reason)].filter(Boolean).join(" ")}
          </Banner>
          <div>
            <Button type="button" variant="primary" onClick={() => onLogin("relogin")} data-testid="lark-relogin">
              <LogInIcon />
              {text.account.relogin}
            </Button>
          </div>
        </div>
      );
      break;
    }
    case "app_error": {
      const reason = connection.reason !== null && connection.reason in t.lark.appErrors ? (connection.reason as keyof typeof t.lark.appErrors) : null;
      const detail = reason === null ? null : t.lark.appErrors[reason];
      // 填错了自己能改：「修改」；其余要管理员在开发者后台处理：「打开开发者后台」。
      const fixable = reason === "invalid_secret" || reason === "app_not_found";
      body = (
        <div className="flex flex-col gap-3" data-testid="lark-account">
          <Banner tone="danger" title={detail === null ? t.lark.gate.appErrorTitle : text.appErrorTitle(detail.title)} data-testid="lark-app-error">
            {detail?.fix}
          </Banner>
          {connection.user === null ? null : <Identity connection={connection} site={site} />}
          <div className="flex flex-wrap items-center gap-2">
            {fixable || connection.app === null ? (
              <Button type="button" variant="primary" onClick={onEdit} data-testid="lark-fix">
                <PencilIcon />
                {text.app.edit}
              </Button>
            ) : (
              <Button variant="primary" asChild data-testid="lark-fix">
                <a href={connection.app.consoleUrl} target="_blank" rel="noreferrer noopener">
                  {text.permissions.openConsole}
                  <ExternalLinkIcon />
                </a>
              </Button>
            )}
            <Button size="sm" variant="secondary" type="button" onClick={() => onLogin(connection.user === null ? "login" : "relogin")}>
              <LogInIcon />
              {connection.user === null ? text.account.signIn : text.account.relogin}
            </Button>
          </div>
        </div>
      );
      break;
    }
    default:
      body = null;
  }

  return (
    <SettingsRow anchor="lark-account" title={text.account.title} description={connection.kind === "signed_out" ? text.account.signedOut : undefined}>
      {body}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={text.account.signOutConfirm.title}
        description={text.account.signOutConfirm.description}
        confirmLabel={text.account.signOutConfirm.confirm}
        onConfirm={() => void signOut()}
      />
    </SettingsRow>
  );
}

function Identity({ connection, site }: { connection: LarkConnectionDto; site: string }) {
  const t = useT();
  const text = t.lark.settings.account;
  const user = connection.user;
  return (
    <div className="flex items-center gap-3" data-testid="lark-identity">
      <Avatar size="lg" className="size-9">
        {user?.avatarUrl == null ? null : <AvatarImage src={user.avatarUrl} alt="" />}
        {user === null ? (
          <AvatarFallback>
            <UserRoundIcon aria-hidden="true" className="size-4" />
          </AvatarFallback>
        ) : (
          <AvatarFallback name={user.name} />
        )}
      </Avatar>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-body font-medium text-foreground">{user === null ? text.unknownUser : text.identity(user.name, site)}</span>
        {connection.authorizedAt === null ? null : (
          <span className="text-caption text-muted-foreground">{text.authorized(formatDate(connection.authorizedAt))}</span>
        )}
      </div>
    </div>
  );
}

function PermissionsRow({ connection, onLogin }: { connection: LarkConnectionDto; onLogin(mode: LarkLoginMode): void }) {
  const t = useT();
  const text = t.lark.settings.permissions;
  const signedIn = connection.kind === "signed_in";
  const missing = signedIn ? connection.missingScopes : [];
  return (
    <SettingsRow anchor="lark-permissions" title={text.title} description={signedIn ? text.descriptionSignedIn : text.descriptionSetup}>
      <ScopeList connection={connection} />
      {signedIn && missing.length === 0 ? null : (
        <div className="flex flex-col gap-2">
          {missing.length === 0 ? null : <span className="text-caption text-muted-foreground">{text.adminHint}</span>}
          <div className="flex flex-wrap items-center gap-2">
            {signedIn ? null : <CopyScopesButton />}
            {connection.app === null ? null : (
              <Button size="sm" variant="ghost" asChild data-testid="lark-open-console">
                <a href={connection.app.consoleUrl} target="_blank" rel="noreferrer noopener">
                  {text.openConsole}
                  <ExternalLinkIcon />
                </a>
              </Button>
            )}
            {/* 管理员开通后，用同一个账号重新登录一次就拿到新权限（需求 4.1；X7 复核 M4）。旧登录在新登录成功前照常可用。 */}
            {missing.length === 0 ? null : (
              <Button size="sm" variant="secondary" type="button" onClick={() => onLogin("relogin")} data-testid="lark-relogin-scopes">
                <LogInIcon />
                {text.relogin}
              </Button>
            )}
          </div>
        </div>
      )}
    </SettingsRow>
  );
}

function AppRow({ connection, onEdit, onChanged }: { connection: LarkConnectionDto; onEdit(): void; onChanged(): void }) {
  const t = useT();
  const text = t.lark.settings;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const app = connection.app;
  if (app === null) return null;
  const remove = async () => {
    setBusy(true);
    try {
      const result = await api.deleteLarkApp();
      showMessage(result.revoked ? text.app.removed : text.account.revokeFailed, result.revoked ? "success" : "warning");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failures.remove });
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <SettingsRow anchor="lark-app" title={text.app.title}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="lark-app">
        {/* App ID（等宽）与站点（正常字体）分成两项，各自不在词中间折行；窄时整项换到下一行。 */}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 text-small text-foreground">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap" data-testid="lark-app-id">
            <span className="text-muted-foreground">{text.app.appIdLabel}</span>
            <code className="font-mono">{app.appIdMasked}</code>
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap" data-testid="lark-app-site">
            <span className="text-muted-foreground">{text.app.siteLabel}</span>
            <span>{t.lark.sites[app.site]}</span>
          </span>
        </span>
        <Button size="sm" variant="secondary" type="button" className="max-md:min-h-11" onClick={onEdit} data-testid="lark-app-edit">
          <PencilIcon />
          {text.app.edit}
        </Button>
        <Button size="sm" variant="danger-ghost" type="button" className="max-md:min-h-11" loading={busy} onClick={() => setConfirming(true)} data-testid="lark-app-remove">
          <Trash2Icon />
          {text.app.remove}
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={text.app.removeConfirm.title}
        description={text.app.removeConfirm.description}
        confirmLabel={text.app.removeConfirm.confirm}
        onConfirm={() => void remove()}
      />
    </SettingsRow>
  );
}

function EditAppDialog({
  open,
  onOpenChange,
  connection,
  onSaved,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  connection: LarkConnectionDto;
  onSaved(next: LarkConnectionDto): void;
}) {
  const text = useT().lark.settings;
  const form = useAppForm(connection, open);
  const app = connection.app;
  const switchesApp = app !== null && (form.appId.trim() !== app.appId || form.site !== app.site);
  const signedIn = connection.kind !== "no_app" && connection.kind !== "signed_out";
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title={text.form.editTitle} description={text.form.editDescription} hasUnsavedChanges={form.dirty}>
      <div className="flex flex-col gap-4" data-testid="lark-edit-app">
        <AppFields form={form} />
        {switchesApp && signedIn ? <Banner tone="warning">{text.form.changeWarning}</Banner> : null}
        {form.failure === null ? null : <InlineError kind={form.failure.kind}>{form.failure.message}</InlineError>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {text.form.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            loading={form.saving}
            data-testid="lark-edit-save"
            onClick={() =>
              void form.submit().then((next) => {
                if (next === null) return;
                onSaved(next);
                onOpenChange(false);
              })
            }
          >
            {text.form.save}
          </Button>
        </div>
      </div>
    </FormDialog>
  );
}

// ── 应用表单 ──────────────────────────────────────────────────────────────

interface AppForm {
  site: LarkSite;
  appId: string;
  secret: string;
  secretSet: boolean;
  touched: boolean;
  saving: boolean;
  failure: Failure | null;
  dirty: boolean;
  errors: { appId: string | null; secret: string | null };
  setSite(site: LarkSite): void;
  setAppId(value: string): void;
  setSecret(value: string): void;
  /** 校验并保存；成功返回新的连接状态，失败（校验或接口）返回 null。 */
  submit(): Promise<LarkConnectionDto | null>;
}

/** 站点、App ID、App Secret 的表单状态（引导与「修改」共用）。reopen 变化时（对话框重新打开）回到已保存的值。 */
function useAppForm(connection: LarkConnectionDto, reopen = true): AppForm {
  const t = useT();
  const text = t.lark.settings.form;
  const saved = connection.app;
  const [site, setSite] = useState<LarkSite>(saved?.site ?? "lark");
  const [appId, setAppId] = useState(saved?.appId ?? "");
  const [secret, setSecret] = useState("");
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  useEffect(() => {
    if (!reopen) return;
    setSite(saved?.site ?? "lark");
    setAppId(saved?.appId ?? "");
    setSecret("");
    setTouched(false);
    setFailure(null);
  }, [reopen]);
  const secretSet = saved?.secretSet === true;
  const trimmedId = appId.trim();
  const errors = {
    appId: trimmedId === "" ? text.appIdRequired : /\s/u.test(trimmedId) ? text.appIdSpaces : null,
    secret: !secretSet && secret.trim() === "" ? text.secretRequired : null,
  };
  const dirty = site !== (saved?.site ?? "lark") || trimmedId !== (saved?.appId ?? "") || secret.trim() !== "";
  return {
    site,
    appId,
    secret,
    secretSet,
    touched,
    saving,
    failure,
    dirty,
    errors,
    setSite: (value) => {
      setSite(value);
      setFailure(null);
    },
    setAppId: (value) => {
      setAppId(value);
      setFailure(null);
    },
    setSecret: (value) => {
      setSecret(value);
      setFailure(null);
    },
    submit: async () => {
      setTouched(true);
      if (errors.appId !== null || errors.secret !== null) return null;
      setSaving(true);
      setFailure(null);
      const body: PutLarkAppRequest = { site, appId: trimmedId, ...(secret.trim() === "" ? {} : { appSecret: secret.trim() }) };
      try {
        const next = await api.putLarkApp(body);
        setSecret("");
        setTouched(false);
        return next;
      } catch (cause) {
        const reported = reportFailure(cause, { surface: "field", title: t.lark.settings.failures.save });
        setFailure(reported.route.outlet === "field" ? reported.failure : null);
        return null;
      } finally {
        setSaving(false);
      }
    },
  };
}

function AppFields({ form }: { form: AppForm }) {
  const t = useT();
  const text = t.lark.settings.form;
  const siteLabel = useId();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span id={siteLabel} className="text-small font-medium text-foreground">
          {text.site}
        </span>
        <RadioGroup aria-labelledby={siteLabel} value={form.site} onValueChange={(value) => form.setSite(value as LarkSite)} className="flex flex-wrap gap-4" data-testid="lark-site">
          {/* 两个站点逐个写出：testid 保持静态（gate-c 的 testid 基线不收动态值）。 */}
          <label className="flex cursor-pointer items-center gap-2 text-small text-foreground">
            <RadioGroupItem value="lark" data-testid="lark-site-lark" />
            {t.lark.sites.lark}
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-small text-foreground">
            <RadioGroupItem value="feishu" data-testid="lark-site-feishu" />
            {t.lark.sites.feishu}
          </label>
        </RadioGroup>
      </div>
      <Field label={text.appId} error={form.touched ? form.errors.appId : undefined} required>
        <Input
          className="font-mono"
          placeholder={text.appIdPlaceholder}
          value={form.appId}
          onChange={(event) => form.setAppId(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          data-testid="lark-app-id"
        />
      </Field>
      <Field
        label={text.appSecret}
        error={form.touched ? form.errors.secret : undefined}
        hint={form.secretSet ? text.secretKeep : undefined}
        required={!form.secretSet}
      >
        <SecretInput
          className="font-mono"
          placeholder={form.secretSet ? text.secretKeep : text.secretPlaceholder}
          value={form.secret}
          onChange={(event) => form.setSecret(event.target.value)}
          data-testid="lark-app-secret"
        />
      </Field>
    </div>
  );
}
