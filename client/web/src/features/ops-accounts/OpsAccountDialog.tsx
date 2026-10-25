import type { OpsTestConnectionRequest, OpsTestConnectionResultDto } from "@suduo/client-contracts";
import type { OpsAccountDto, OpsAccountKind, OpsEnvironment, OpsMysqlTlsMode, OpsSshAuthMethod } from "@suduo/cloud-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon, CheckCircle2Icon, InfoIcon, PlugZapIcon, XCircleIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { FormDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { MultilineValue, SecretInput } from "../settings/components/SecretInput.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  emptyOpsDraft,
  opsDraftConnection,
  opsDraftFrom,
  opsDraftsEqual,
  opsDraftSecret,
  planOpsSave,
  switchOpsKind,
  type OpsDraft,
  type OpsDraftErrors,
} from "./logic.js";
import { opsAccountKeys } from "./queries.js";

/** 测试连接后表单里指纹的变化：填入了新取得的指纹，或与原来登记的不一样（醒目提示，可以恢复原来的）。 */
type FingerprintNote = { kind: "filled"; fingerprint: string } | { kind: "changed"; before: string; after: string };

/**
 * 新建 / 修改运维账号（团队运维账号 4.1；技术设计 4.5、K22）：
 * - 先选类型（创建后不能改），再按类型显示字段：MySQL 主机 / 端口 / 用户名 / 密码 / 默认库 / 加密连接 / 只读；
 *   SSH 主机 / 端口 / 用户名 / 认证方式（密码，或私钥 + 口令）/ 服务器指纹；公共的名称、备注、环境。
 * - 密码类字段只写不回显：修改时留空表示不改。云端是明文 HTTP 且没放开时置灰（以云端的 transport 为准，K13）。
 * - 「测试连接」从这台电脑连一次：新账号用表单里的值；已保存的账号密码留空时用已存的密码（云端记一条「测试连接」）。
 *   SSH 把这次取得的指纹填进表单；与原来登记的不同时醒目写「服务器指纹变了」，可以恢复原来的（人来决定，ADR-0004）。
 * - 测试结果只告知，不阻止保存（需求 4.1）。
 */
export function OpsAccountDialog({
  projectId,
  target,
  credentialsBlocked,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  target: OpsAccountDto | "new" | null;
  /** 云端是明文 HTTP 且没放开：凭据字段置灰。 */
  credentialsBlocked: boolean;
  onOpenChange(open: boolean): void;
  onSaved(account: OpsAccountDto, created: boolean): void;
}) {
  const t = useT();
  const text = t.opsAccounts.form;
  const queryClient = useQueryClient();
  const initialFor = (value: typeof target): OpsDraft => (value === null || value === "new" ? emptyOpsDraft() : opsDraftFrom(value));
  const [draft, setDraft] = useState<OpsDraft>(() => initialFor(target));
  const [openedFor, setOpenedFor] = useState(target);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<OpsTestConnectionResultDto | null>(null);
  const [testFailure, setTestFailure] = useState<Failure | null>(null);
  const [testErrors, setTestErrors] = useState<OpsDraftErrors>({});
  const [fingerprintNote, setFingerprintNote] = useState<FingerprintNote | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const kindLabelId = useId();
  const environmentLabelId = useId();
  const tlsLabelId = useId();
  const authLabelId = useId();
  if (openedFor !== target) {
    setOpenedFor(target);
    setDraft(initialFor(target));
    setAttempted(false);
    setFailure(null);
    setTestResult(null);
    setTestFailure(null);
    setTestErrors({});
    setFingerprintNote(null);
  }
  const existing = target !== null && target !== "new" ? target : null;
  const initial = initialFor(target);
  const dirty = !opsDraftsEqual(draft, initial);
  const plan = planOpsSave(draft, existing, text);
  const errors: OpsDraftErrors = { ...testErrors, ...(attempted && plan.kind === "invalid" ? plan.errors : {}) };
  const set = <K extends keyof OpsDraft>(field: K, value: OpsDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    if (testErrors[field as keyof OpsDraftErrors] !== undefined) setTestErrors((current) => ({ ...current, [field]: undefined }));
  };
  const secretHint = credentialsBlocked ? text.secretBlocked : existing?.secretSet === true ? text.secretKeep : text.secretOptional;
  const usesKey = draft.kind === "ssh" && draft.auth === "privateKey";

  const focusFirstError = () => requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());

  const submit = async () => {
    setAttempted(true);
    if (plan.kind === "invalid") {
      focusFirstError();
      return;
    }
    if (plan.kind === "unchanged") {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    setFailure(null);
    try {
      const saved =
        plan.kind === "create" ? await api.createOpsAccount(projectId, plan.body) : await api.updateOpsAccount((existing as OpsAccountDto).id, plan.body);
      await queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(projectId) });
      onSaved(saved, plan.kind === "create");
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTestResult(null);
    setTestFailure(null);
    setFingerprintNote(null);
    const connection = opsDraftConnection(draft, text);
    if (!connection.ok) {
      setTestErrors(connection.errors);
      focusFirstError();
      return;
    }
    const secret = opsDraftSecret(draft, connection.value, text);
    if (!secret.ok) {
      setTestErrors(secret.errors);
      focusFirstError();
      return;
    }
    // 新账号要用表单里的凭据测（SSH 还没有指纹时只取指纹，不必有凭据）。
    const fingerprintOnly = draft.kind === "ssh" && draft.fingerprint.trim() === "";
    if (existing === null && secret.value === undefined && !fingerprintOnly) {
      setTestErrors(usesKey ? { privateKey: text.errors.privateKey } : { password: text.errors.password });
      focusFirstError();
      return;
    }
    setTestErrors({});
    const body: OpsTestConnectionRequest = {
      ...(existing === null ? {} : { accountId: existing.id }),
      kind: draft.kind,
      connection: connection.value,
      ...(secret.value === undefined ? {} : { secret: secret.value }),
    };
    setTesting(true);
    try {
      const result = await api.testOpsConnection(body);
      setTestResult(result);
      const fingerprint = result.hostKeyFingerprint;
      if (draft.kind === "ssh" && fingerprint !== null) {
        const before = draft.fingerprint.trim().replace(/=+$/u, "");
        if (before !== fingerprint) {
          setDraft((current) => ({ ...current, fingerprint }));
          setFingerprintNote(before === "" ? { kind: "filled", fingerprint } : { kind: "changed", before, after: fingerprint });
        }
      }
      // 用已存的凭据测过：云端记了一条「测试连接」。
      if (result.secretSource === "saved") void queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(projectId) });
    } catch (cause) {
      setTestFailure(classifyFailure(cause));
    } finally {
      setTesting(false);
    }
  };

  return (
    <FormDialog
      open={target !== null}
      onOpenChange={onOpenChange}
      size="lg"
      title={existing === null ? text.createTitle : text.editTitle(existing.name)}
      description={text.description}
      hasUnsavedChanges={dirty}
    >
      <form
        ref={formRef}
        className="flex flex-col gap-4"
        data-testid="ops-account-form"
        data-kind={draft.kind}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <span id={kindLabelId} className="text-small font-medium text-foreground">{text.kind}</span>
          {existing === null ? (
            <SegmentedControl<OpsAccountKind>
              aria-labelledby={kindLabelId}
              data-testid="ops-form-kind"
              value={draft.kind}
              options={[
                { value: "mysql", label: t.opsAccounts.kinds.mysql },
                { value: "ssh", label: t.opsAccounts.kinds.ssh },
              ]}
              onValueChange={(kind) => {
                setDraft((current) => switchOpsKind(current, kind));
                setTestResult(null);
                setFingerprintNote(null);
              }}
            />
          ) : (
            <p className="m-0 text-small text-foreground" data-testid="ops-form-kind-fixed">
              {t.opsAccounts.kinds[existing.kind]}
              <span className="ml-2 text-caption text-subtle-foreground">{text.kindFixed}</span>
            </p>
          )}
        </div>

        <Field label={text.name} required error={errors.name} hint={text.nameHint}>
          <Input data-testid="ops-form-name" value={draft.name} onChange={(event) => set("name", event.target.value)} />
        </Field>

        <div className="flex flex-col gap-1.5">
          <span id={environmentLabelId} className="text-small font-medium text-foreground">
            {text.environment}
            <span className="ml-0.5 text-danger" aria-hidden="true">*</span>
          </span>
          <SegmentedControl<OpsEnvironment | "">
            aria-labelledby={environmentLabelId}
            data-testid="ops-form-environment"
            value={draft.environment}
            options={[
              { value: "dev", label: t.opsAccounts.environments.dev },
              { value: "test", label: t.opsAccounts.environments.test },
              { value: "prod", label: t.opsAccounts.environments.prod },
            ]}
            onValueChange={(environment) => set("environment", environment)}
            className="self-start"
          />
          {errors.environment === undefined ? null : (
            <p role="alert" className="m-0 text-caption text-danger">{errors.environment}</p>
          )}
          <p className="m-0 text-caption text-subtle-foreground">{text.environmentHint}</p>
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
          <Field label={text.host} required error={errors.host}>
            <Input data-testid="ops-form-host" className="font-mono" placeholder="10.0.1.20" value={draft.host} onChange={(event) => set("host", event.target.value)} />
          </Field>
          <Field label={text.port} required error={errors.port}>
            <Input data-testid="ops-form-port" className="font-mono" inputMode="numeric" value={draft.port} onChange={(event) => set("port", event.target.value)} />
          </Field>
        </div>
        <Field label={text.username} required error={errors.username}>
          <Input data-testid="ops-form-username" className="font-mono" autoComplete="off" spellCheck={false} value={draft.username} onChange={(event) => set("username", event.target.value)} />
        </Field>

        {draft.kind === "ssh" ? (
          <div className="flex flex-col gap-1.5">
            <span id={authLabelId} className="text-small font-medium text-foreground">{text.auth}</span>
            <SegmentedControl<OpsSshAuthMethod>
              aria-labelledby={authLabelId}
              data-testid="ops-form-auth"
              value={draft.auth}
              options={[
                { value: "password", label: text.authPassword },
                { value: "privateKey", label: text.authPrivateKey },
              ]}
              onValueChange={(auth) => set("auth", auth)}
              className="self-start"
            />
          </div>
        ) : null}

        {usesKey ? (
          <>
            <Field label={text.privateKey} error={errors.privateKey} hint={secretHint}>
              <MultilineValue
                data-testid="ops-form-private-key"
                masked
                rows={4}
                className="font-mono"
                placeholder={existing?.secretSet === true ? "" : text.privateKeyPlaceholder}
                disabled={credentialsBlocked}
                value={draft.privateKey}
                onChange={(event) => set("privateKey", event.target.value)}
              />
            </Field>
            <Field label={text.passphrase} error={errors.passphrase}>
              <SecretInput data-testid="ops-form-passphrase" disabled={credentialsBlocked} value={draft.passphrase} onChange={(event) => set("passphrase", event.target.value)} />
            </Field>
          </>
        ) : (
          <Field label={text.password} error={errors.password} hint={secretHint}>
            <SecretInput data-testid="ops-form-password" disabled={credentialsBlocked} value={draft.password} onChange={(event) => set("password", event.target.value)} />
          </Field>
        )}

        {draft.kind === "mysql" ? (
          <>
            <Field label={text.database} error={errors.database}>
              <Input data-testid="ops-form-database" className="font-mono" value={draft.database} onChange={(event) => set("database", event.target.value)} />
            </Field>
            <div className="flex flex-col gap-1.5">
              <span id={tlsLabelId} className="text-small font-medium text-foreground">{text.tls}</span>
              <SegmentedControl<OpsMysqlTlsMode>
                aria-labelledby={tlsLabelId}
                data-testid="ops-form-tls"
                value={draft.tls}
                options={[
                  { value: "off", label: text.tlsOff },
                  { value: "required", label: text.tlsRequired },
                ]}
                onValueChange={(tls) => set("tls", tls)}
                className="self-start"
              />
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-small">
              <Checkbox className="mt-0.5" data-testid="ops-form-read-only" checked={draft.readOnly} onCheckedChange={(checked) => set("readOnly", checked === true)} />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{text.readOnly}</span>
                <span className="text-caption text-subtle-foreground">{text.readOnlyHint}</span>
              </span>
            </label>
          </>
        ) : (
          <Field label={text.fingerprint} error={errors.fingerprint} hint={text.fingerprintHint}>
            <Input
              data-testid="ops-form-fingerprint"
              className="font-mono"
              placeholder="SHA256:…"
              spellCheck={false}
              autoComplete="off"
              value={draft.fingerprint}
              onChange={(event) => {
                set("fingerprint", event.target.value);
                setFingerprintNote(null);
              }}
            />
          </Field>
        )}
        {draft.kind !== "ssh" || fingerprintNote === null ? null : fingerprintNote.kind === "filled" ? (
          <Note tone="info" data-testid="ops-form-fingerprint-filled">{text.fingerprintFilled(fingerprintNote.fingerprint)}</Note>
        ) : (
          <Note tone="danger" data-testid="ops-form-fingerprint-changed">
            <span className="flex flex-col items-start gap-1.5">
              <span className="font-medium break-all">{text.fingerprintChanged(fingerprintNote.before, fingerprintNote.after)}</span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="ops-form-fingerprint-restore"
                onClick={() => {
                  setDraft((current) => ({ ...current, fingerprint: fingerprintNote.before }));
                  setFingerprintNote(null);
                }}
              >
                {text.restoreFingerprint}
              </Button>
            </span>
          </Note>
        )}

        <Field label={text.note} error={errors.note} hint={text.noteHint}>
          <Textarea data-testid="ops-form-note" rows={2} value={draft.note} onChange={(event) => set("note", event.target.value)} />
        </Field>

        <div data-testid="ops-form-notes">
          <OpsNotes />
        </div>

        {testResult === null ? null : <TestResult result={testResult} />}
        {testFailure === null ? null : <InlineError kind={testFailure.kind}>{testFailure.message}</InlineError>}
        {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="mr-auto flex flex-col">
            <Button type="button" variant="secondary" loading={testing} disabled={saving} onClick={() => void test()} data-testid="ops-form-test" className="self-start">
              <PlugZapIcon />
              {text.test}
            </Button>
            <span className="mt-1 text-caption text-subtle-foreground">{existing === null ? text.testFormHint : text.testSavedHint}</span>
          </div>
          <Button type="button" disabled={saving} onClick={() => onOpenChange(false)}>
            {text.cancel}
          </Button>
          <Button type="submit" variant="primary" loading={saving} data-testid="ops-form-submit">
            {existing === null ? text.create : text.save}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

/** 测试连接的结果：说明文字来自本机服务（按界面语言，已抹掉凭据）。 */
function TestResult({ result }: { result: OpsTestConnectionResultDto }) {
  const text = useT().opsAccounts.form;
  const tone = result.outcome === "connected" ? "success" : result.outcome === "fingerprint_only" ? "info" : "danger";
  const heading = result.outcome === "connected" ? text.testConnected : result.outcome === "fingerprint_only" ? text.testFingerprintOnly : text.testFailed;
  return (
    <Note tone={tone} data-testid="ops-form-test-result" data-outcome={result.outcome}>
      <span className="font-medium">{heading}</span>
      {" · "}
      <span className="break-words">{result.message}</span>
    </Note>
  );
}

const NOTE_TONES = {
  info: { className: "bg-primary-soft text-foreground", icon: <InfoIcon className="mt-0.5 size-4 shrink-0 text-primary-text" aria-hidden="true" /> },
  success: { className: "bg-success-soft text-foreground", icon: <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" /> },
  warning: { className: "bg-warning-soft text-foreground", icon: <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" /> },
  danger: { className: "bg-danger-soft text-foreground", icon: <XCircleIcon className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" /> },
} as const;

function Note({ tone, children, ...rest }: { tone: keyof typeof NOTE_TONES; children: ReactNode; "data-testid": string; "data-outcome"?: string }) {
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={cn("flex items-start gap-2 rounded-md px-3 py-2 text-small", NOTE_TONES[tone].className)} {...rest}>
      {NOTE_TONES[tone].icon}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** 表单与页顶都写的两句固定提示（需求 4.1「提示」）。 */
export function OpsNotes() {
  const text = useT().opsAccounts.tab;
  return (
    <div className="flex flex-col gap-1 rounded-md bg-muted px-3 py-2 text-caption text-muted-foreground">
      <p className="m-0 flex items-start gap-1.5">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        {text.noteAgent}
      </p>
      <p className="m-0 flex items-start gap-1.5">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        {text.noteNetwork}
      </p>
    </div>
  );
}
