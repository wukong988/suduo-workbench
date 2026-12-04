import type { OpsTestConnectionResultDto } from "@suduo/client-contracts";
import type { OpsAccountDto, OpsAccountKind, OpsEnvironment, OpsMysqlTlsMode, OpsSshAuthMethod } from "@suduo/cloud-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon, CheckCircle2Icon, InfoIcon, PlugZapIcon, XCircleIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { FormDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { MultilineValue, SecretInput, textSecuritySupported } from "../settings/components/SecretInput.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  credentialsAllowed,
  emptyOpsDraft,
  fingerprintOutcome,
  lineCount,
  opsDraftFrom,
  opsDraftHasSecret,
  opsDraftsEqual,
  planOpsSave,
  planOpsTest,
  switchOpsKind,
  withoutSecrets,
  type OpsDraft,
  type OpsDraftErrors,
  type OpsTransportState,
} from "./logic.js";
import { opsAccountKeys } from "./queries.js";

/** 测试连接后表单里指纹的变化（SSH 服务器指纹、MySQL 服务器证书指纹）：填入了新取得的指纹，或与登记的不同（不替换，由人决定）。 */
type FingerprintField = "fingerprint" | "tlsFingerprint";
type FingerprintNote = { field: FingerprintField; kind: "filled"; value: string } | { field: FingerprintField; kind: "changed"; before: string; after: string };

/**
 * 新建 / 修改运维账号（团队运维账号 4.1；技术设计 4.5、4.7、K13、K22）：
 * - 先选类型（创建后不能改），再按类型显示字段：MySQL 主机 / 端口 / 用户名 / 密码（或「无密码」）/ 默认库 / 加密连接 /
 *   服务器证书指纹（可选）/ 只读；SSH 主机 / 端口 / 用户名 / 认证方式（密码，或私钥 + 口令）/ 服务器指纹；公共的名称、备注、环境。
 * - 密码类字段只写不回显：修改时留空表示不改。云端确认了是加密链路（或部署方显式放开明文）才能填写、才会发出；还在确认、
 *   确认不了、确认是没放开的明文时一律置灰，已经填进去的清掉（K13）。
 * - 「测试连接」从这台电脑连一次：新账号用表单里的值；已保存的账号凭据留空时用已存的（云端记一条「测试连接」）。
 *   取到的指纹：表单里原来没有就填入并说明；原来有而不一样就不替换，醒目提示，由人点「改用新指纹」（需求 D10，ADR-0004）。
 * - 测试结果只告知，不阻止保存（需求 4.1）。
 */
export function OpsAccountDialog({
  projectId,
  target,
  transport,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  target: OpsAccountDto | "new" | null;
  /** 云端的链路情况（见 logic.ts 的 opsTransportState）与「重试」。 */
  transport: { state: OpsTransportState; retry(): void };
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
  const environmentErrorId = useId();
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
  const allowSecret = credentialsAllowed(transport.state);
  // 填完以后才变成不能填（云端改了配置、重新确认失败）：草稿里的凭据一并清掉，不留在界面上，也不会被发出去。
  const hasSecret = opsDraftHasSecret(draft);
  useEffect(() => {
    if (!allowSecret && hasSecret) setDraft((current) => withoutSecrets(current));
  }, [allowSecret, hasSecret]);

  const existing = target !== null && target !== "new" ? target : null;
  const initial = initialFor(target);
  const dirty = !opsDraftsEqual(draft, initial);
  const plan = planOpsSave(draft, existing, text, allowSecret);
  const errors: OpsDraftErrors = { ...testErrors, ...(attempted && plan.kind === "invalid" ? plan.errors : {}) };
  const set = <K extends keyof OpsDraft>(field: K, value: OpsDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    if (testErrors[field as keyof OpsDraftErrors] !== undefined) setTestErrors((current) => ({ ...current, [field]: undefined }));
  };
  const secretUnavailable = transport.state === "blocked" ? text.secretBlocked : transport.state === "checking" ? text.secretChecking : text.secretUnconfirmed;
  // 不能填时说明与「重试」写在凭据字段下方（secretBlockedNote），字段自己不再重复。
  const secretHint = !allowSecret ? undefined : existing?.secretSet === true ? text.secretKeep : text.secretOptional;
  const usesKey = draft.kind === "ssh" && draft.auth === "privateKey";

  const focusFirstError = () =>
    requestAnimationFrame(() => {
      const invalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      // 分段选择（环境）本身不能获焦：落到它的第一个选项上。
      (invalid?.matches("input, textarea, button, select") === true ? invalid : invalid?.querySelector<HTMLElement>("button"))?.focus();
    });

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
    const planned = planOpsTest(draft, existing, text, allowSecret, secretUnavailable);
    if (!planned.ok) {
      setTestErrors(planned.errors);
      focusFirstError();
      return;
    }
    setTestErrors({});
    setTesting(true);
    try {
      const result = await api.testOpsConnection(planned.body);
      setTestResult(result);
      const field: FingerprintField = draft.kind === "ssh" ? "fingerprint" : "tlsFingerprint";
      const outcome = fingerprintOutcome(draft[field], draft.kind === "ssh" ? result.hostKeyFingerprint : result.tlsFingerprint);
      if (outcome?.kind === "filled") {
        setDraft((current) => ({ ...current, [field]: outcome.value }));
        setFingerprintNote({ field, kind: "filled", value: outcome.value });
      } else if (outcome?.kind === "changed") {
        // 不替换：表单里仍是登记的指纹，由人决定要不要改用新的。
        setFingerprintNote({ field, kind: "changed", before: outcome.before, after: outcome.after });
      }
      // 用已存的凭据测过：云端记了一条「测试连接」。
      if (result.secretSource === "saved") void queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(projectId) });
    } catch (cause) {
      setTestFailure(classifyFailure(cause));
    } finally {
      setTesting(false);
    }
  };

  const fingerprintNoteFor = (field: FingerprintField) =>
    fingerprintNote === null || fingerprintNote.field !== field ? null : fingerprintNote.kind === "filled" ? (
      <Note tone="info" data-testid="ops-form-fingerprint-filled">
        {field === "fingerprint" ? text.fingerprintFilled(fingerprintNote.value) : text.tlsFingerprintFilled(fingerprintNote.value)}
      </Note>
    ) : (
      <Note tone="danger" data-testid="ops-form-fingerprint-changed">
        <span className="flex flex-col items-start gap-1.5">
          <span className="font-medium break-all">
            {field === "fingerprint"
              ? text.fingerprintChanged(fingerprintNote.before, fingerprintNote.after)
              : text.tlsFingerprintChanged(fingerprintNote.before, fingerprintNote.after)}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="ops-form-fingerprint-use-new"
            onClick={() => {
              setDraft((current) => ({ ...current, [field]: fingerprintNote.after }));
              setFingerprintNote(null);
            }}
          >
            {text.useNewFingerprint}
          </Button>
        </span>
      </Note>
    );

  const secretBlockedNote =
    allowSecret ? null : (
      <div className="-mt-2 flex items-center gap-2 text-caption text-warning" role="status" data-testid="ops-form-secret-unavailable" data-transport={transport.state}>
        <span>{secretUnavailable}</span>
        {transport.state === "unknown" ? (
          <Button type="button" size="sm" variant="ghost" onClick={transport.retry} data-testid="ops-form-transport-retry">
            {text.transportRetry}
          </Button>
        ) : null}
      </div>
    );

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
              className="self-start"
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
            aria-invalid={errors.environment !== undefined}
            {...(errors.environment === undefined ? {} : { "aria-describedby": environmentErrorId })}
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
            <p id={environmentErrorId} role="alert" className="m-0 text-caption text-danger">{errors.environment}</p>
          )}
          <p className="m-0 text-caption text-subtle-foreground">{text.environmentHint}</p>
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3 max-md:grid-cols-1">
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
              <PrivateKeyInput
                data-testid="ops-form-private-key"
                disabled={!allowSecret}
                placeholder={existing?.secretSet === true ? "" : text.privateKeyPlaceholder}
                value={draft.privateKey}
                onValueChange={(value) => set("privateKey", value)}
              />
            </Field>
            <Field label={text.passphrase} error={errors.passphrase}>
              <SecretInput data-testid="ops-form-passphrase" disabled={!allowSecret} value={draft.passphrase} onChange={(event) => set("passphrase", event.target.value)} />
            </Field>
          </>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Field label={text.password} error={errors.password} hint={secretHint}>
              <SecretInput
                data-testid="ops-form-password"
                disabled={!allowSecret || (draft.kind === "mysql" && draft.noPassword)}
                value={draft.password}
                onChange={(event) => set("password", event.target.value)}
              />
            </Field>
            {draft.kind === "mysql" ? (
              <label className="flex cursor-pointer items-start gap-2 text-small">
                <Checkbox
                  className="mt-0.5"
                  data-testid="ops-form-no-password"
                  disabled={!allowSecret}
                  checked={draft.noPassword}
                  onCheckedChange={(checked) => setDraft((current) => ({ ...current, noPassword: checked === true, password: checked === true ? "" : current.password }))}
                />
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium text-foreground">{text.noPassword}</span>
                  {draft.noPassword ? <span className="text-caption text-subtle-foreground">{text.noPasswordHint}</span> : null}
                </span>
              </label>
            ) : null}
          </div>
        )}
        {secretBlockedNote}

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
            <Field label={text.tlsFingerprint} error={errors.tlsFingerprint} hint={text.tlsFingerprintHint}>
              <Input
                data-testid="ops-form-tls-fingerprint"
                className="font-mono"
                placeholder="SHA256:…"
                spellCheck={false}
                autoComplete="off"
                value={draft.tlsFingerprint}
                onChange={(event) => {
                  set("tlsFingerprint", event.target.value);
                  setFingerprintNote(null);
                }}
              />
            </Field>
            {fingerprintNoteFor("tlsFingerprint")}
            <label className="flex cursor-pointer items-start gap-2 text-small">
              <Checkbox className="mt-0.5" data-testid="ops-form-read-only" checked={draft.readOnly} onCheckedChange={(checked) => set("readOnly", checked === true)} />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{text.readOnly}</span>
                <span className="text-caption text-subtle-foreground">{text.readOnlyHint}</span>
              </span>
            </label>
          </>
        ) : (
          <>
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
            {fingerprintNoteFor("fingerprint")}
          </>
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

/**
 * 私钥输入：浏览器能遮挡多行文字时用多行框（圆点遮挡）；遮不了时（组件约定见 SecretInput 的 textSecuritySupported）退回
 * 不显示内容的方式——一个密码框只用来接粘贴，粘进来的私钥（含换行）只放在表单状态里，框里写「已粘贴私钥（N 行）」，可清空。
 */
function PrivateKeyInput({
  value,
  onValueChange,
  disabled,
  placeholder,
  ...rest
}: {
  value: string;
  onValueChange(value: string): void;
  disabled: boolean;
  placeholder: string;
  "data-testid": string;
  id?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
  const text = useT().opsAccounts.form;
  if (textSecuritySupported()) {
    return (
      <MultilineValue
        {...rest}
        masked
        rows={4}
        className="font-mono"
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
      />
    );
  }
  return (
    <div className="flex items-center gap-2" data-private-key-fallback="true">
      <SecretInput
        {...rest}
        className="flex-1"
        disabled={disabled}
        // 只接粘贴：框里永远是空的（打的字不留），粘进来的私钥只放在表单状态里。
        value=""
        onChange={() => undefined}
        placeholder={value === "" ? text.privateKeyPasteHint : text.privateKeyPasted(lineCount(value.trimEnd()))}
        onPaste={(event) => {
          event.preventDefault();
          onValueChange(event.clipboardData.getData("text"));
        }}
      />
      {value === "" ? null : (
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => onValueChange("")}>
          {text.privateKeyClear}
        </Button>
      )}
    </div>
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
