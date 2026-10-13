import type { CapabilityDto } from "@suduo/client-contracts";
import { KeyRoundIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { api } from "../../../../api/client.js";
import { FormDialog, InlineError } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import type { Failure } from "../../../../feedback/types.js";
import { useT } from "../../../../i18n/provider.js";
import {
  buildMcpUpdate,
  draftsEqual,
  emptyMcpDraft,
  hasErrors,
  keepsStoredSecret,
  mcpConfigInput,
  mcpDraftFrom,
  newFieldDraft,
  undefinedVarRefs,
  validateMcpDraft,
  type FieldDraft,
  type FieldKind,
  type McpDraft,
} from "./capability-logic.js";

/**
 * 添加 / 修改「我的 MCP」（需求 4.2）：命令行（命令、参数、环境变量）或 HTTP（地址、请求头），另有「密钥变量」可在参数或地址里用 `${名}` 引用。
 * 任意环境变量 / 请求头可标「密钥」：值只存在本机，读回只有掩码；修改时密钥留空 = 保留原值（不发值）。
 * 只改名称不发 config（不让 SuDuo 停掉在跑的连接）；什么都没改直接关掉。
 */
export function McpCapabilityDialog({
  target,
  onOpenChange,
  onSaved,
}: {
  target: CapabilityDto | "new" | null;
  onOpenChange(open: boolean): void;
  /** configChanged：连接方式改了（上次的测试结果作废）。 */
  onSaved(capability: CapabilityDto, configChanged: boolean): void;
}) {
  const t = useT();
  const text = t.settingsCapabilities.mcpForm;
  const transportText = t.settingsCapabilities.list.transport;
  const initialFor = (value: typeof target) => (value === null || value === "new" ? emptyMcpDraft() : mcpDraftFrom(value));
  const [draft, setDraft] = useState<McpDraft>(() => initialFor(target));
  const [openedFor, setOpenedFor] = useState(target);
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const transportLabelId = useId();
  if (openedFor !== target) {
    setOpenedFor(target);
    setDraft(initialFor(target));
    setAttempted(false);
    setFailure(null);
  }
  const creating = target === "new";
  const existing = target !== null && target !== "new" ? target : null;
  const dirty = !draftsEqual(draft, initialFor(target));
  const errors = validateMcpDraft(draft, t);
  const shown = attempted ? errors : { fields: {}, rows: {} };
  const missingVars = undefinedVarRefs(draft);

  const set = <K extends keyof McpDraft>(field: K, value: McpDraft[K]) => setDraft((current) => ({ ...current, [field]: value }));

  const submit = async () => {
    setAttempted(true);
    if (hasErrors(errors)) {
      // 焦点落到第一个出错的控件（提示已经通过 aria-describedby / aria-invalid 关联）。
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    let request: () => Promise<CapabilityDto>;
    let configChanged = true;
    if (existing === null) {
      request = () => api.createMcpCapability({ name: draft.name.trim(), config: mcpConfigInput(draft) });
    } else {
      const body = buildMcpUpdate(existing, draft);
      if (body === null) {
        onOpenChange(false);
        return;
      }
      configChanged = body.config !== undefined;
      request = () => api.updateMcpCapability(existing.id, body);
    }
    setSaving(true);
    setFailure(null);
    try {
      onSaved(await request(), configChanged);
    } catch (cause) {
      const reported = reportFailure(cause, { surface: "field" });
      if (reported.route.outlet === "field") setFailure(reported.failure);
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormDialog
      open={target !== null}
      onOpenChange={onOpenChange}
      size="lg"
      title={existing === null ? text.addTitle : text.editTitle(existing.name)}
      description={text.description}
      hasUnsavedChanges={dirty}
    >
      <form
        ref={formRef}
        className="flex flex-col gap-4"
        data-testid="capability-mcp-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field
          label={text.name}
          required
          error={shown.fields.name}
          hint={existing === null ? text.nameHint : text.nameHintEdit(existing.shortName)}
        >
          <Input data-testid="capability-mcp-name" value={draft.name} onChange={(event) => set("name", event.target.value)} />
        </Field>

        <div className="flex flex-col gap-1.5">
          <span id={transportLabelId} className="text-small font-medium text-foreground">
            {text.transport}
          </span>
          <SegmentedControl
            aria-labelledby={transportLabelId}
            data-testid="capability-mcp-transport"
            value={draft.transport}
            options={[
              { value: "stdio", label: transportText.stdio },
              { value: "http", label: transportText.http },
            ]}
            onValueChange={(value) => set("transport", value)}
          />
          {existing?.mcp != null && existing.mcp.transport !== draft.transport ? (
            <p className="m-0 text-caption text-warning" data-testid="capability-transport-change" role="status">
              {existing.mcp.transport === "stdio" ? text.transportChange.fromStdio : text.transportChange.fromHttp}
            </p>
          ) : null}
        </div>

        {draft.transport === "stdio" ? (
          <>
            <Field label={text.command} required error={shown.fields.command} hint={text.commandHint}>
              <Input
                data-testid="capability-mcp-command"
                className="font-mono"
                placeholder="npx"
                value={draft.command}
                onChange={(event) => set("command", event.target.value)}
              />
            </Field>
            <Field label={text.args} error={shown.fields.args} hint={text.argsHint}>
              <Input
                data-testid="capability-mcp-args"
                className="font-mono"
                placeholder="-y @acme/pg-mcp --readonly"
                value={draft.args}
                onChange={(event) => set("args", event.target.value)}
              />
            </Field>
            <FieldsEditor
              kind="env"
              label={text.env}
              hint={text.envHint}
              rows={draft.env}
              error={shown.rows.env}
              onChange={(rows) => set("env", rows)}
            />
          </>
        ) : (
          <>
            <Field label={text.url} required error={shown.fields.url} hint={text.urlHint}>
              <Input
                data-testid="capability-mcp-url"
                className="font-mono"
                placeholder="https://mcp.example.com/mcp"
                value={draft.url}
                onChange={(event) => set("url", event.target.value)}
              />
            </Field>
            <FieldsEditor
              kind="header"
              label={text.headers}
              hint={text.headersHint}
              rows={draft.headers}
              error={shown.rows.header}
              onChange={(rows) => set("headers", rows)}
            />
          </>
        )}

        <FieldsEditor
          kind="var"
          label={text.secretVars}
          hint={text.secretVarsHint}
          rows={draft.secretVars}
          error={shown.rows.var}
          onChange={(rows) => set("secretVars", rows)}
        />
        {missingVars.length === 0 ? null : (
          <p className="m-0 text-caption text-warning" data-testid="capability-undefined-vars" role="status">
            {text.undefinedVars(missingVars)}
          </p>
        )}

        <div className="flex flex-col gap-1.5 rounded-md bg-muted px-3 py-2 text-small text-muted-foreground">
          <p className="m-0">{text.secretsNote}</p>
          <p className="m-0">{text.oauthNote}</p>
        </div>

        {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}

        <div className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={() => onOpenChange(false)}>
            {text.cancel}
          </Button>
          <Button type="submit" variant="primary" loading={saving} data-testid="capability-mcp-submit">
            {creating ? text.add : text.save}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

/**
 * 环境变量 / 请求头 / 密钥变量的编辑行：名字、值、「密钥」（密钥变量一律是密钥）、删除。
 * 密钥的值用密码框；已保存的密钥在值框里提示掩码，留空 = 保留。
 */
function FieldsEditor({
  kind,
  label,
  hint,
  rows,
  error,
  onChange,
}: {
  kind: FieldKind;
  label: string;
  hint: string;
  rows: readonly FieldDraft[];
  error: { message: string; rowKey: string } | undefined;
  onChange(rows: FieldDraft[]): void;
}) {
  const text = useT().settingsCapabilities.fields;
  const hintId = useId();
  const errorId = useId();
  const update = (key: string, patch: Partial<FieldDraft>) => onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  return (
    <fieldset
      className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
      data-testid="capability-fields"
      data-kind={kind}
      aria-describedby={error === undefined ? hintId : `${errorId} ${hintId}`}
    >
      <legend className="mb-1.5 p-0 text-small font-medium text-foreground">{label}</legend>
      {rows.map((row, index) => {
        const kept = keepsStoredSecret(row, kind);
        const invalid = error?.rowKey === row.key;
        return (
          <div
            key={row.key}
            className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto_auto] items-center gap-2"
            data-testid="capability-field-row"
            data-kind={kind}
          >
            <Input
              aria-label={text.nameLabel(label, index + 1)}
              aria-invalid={invalid || undefined}
              data-testid="capability-field-name"
              className="font-mono"
              placeholder={text.namePlaceholder[kind]}
              value={row.name}
              onChange={(event) => update(row.key, { name: event.target.value })}
            />
            <Input
              aria-label={text.valueLabel(label, index + 1)}
              data-testid="capability-field-value"
              data-secret={row.secret ? "true" : "false"}
              type={row.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              placeholder={kept && row.stored !== null ? text.keepPlaceholder(row.stored.masked) : row.secret ? text.secretPlaceholder : text.valuePlaceholder}
              value={row.value}
              onChange={(event) => update(row.key, { value: event.target.value })}
            />
            {kind === "var" ? (
              <span className="inline-flex items-center gap-1 text-caption text-subtle-foreground">
                <KeyRoundIcon aria-hidden="true" className="size-3.5" />
                {text.alwaysSecret}
              </span>
            ) : (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption text-foreground">
                <Checkbox
                  data-testid="capability-field-secret"
                  checked={row.secret}
                  onCheckedChange={(checked) => update(row.key, { secret: checked === true })}
                />
                {text.secret}
              </label>
            )}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={text.remove(row.name.trim())}
              data-testid="capability-field-remove"
              onClick={() => onChange(rows.filter((item) => item.key !== row.key))}
            >
              <XIcon />
            </Button>
          </div>
        );
      })}
      {error === undefined ? null : (
        <p id={errorId} role="alert" className="m-0 text-caption text-danger">
          {error.message}
        </p>
      )}
      <div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="capability-field-add"
          data-kind={kind}
          onClick={() => onChange([...rows, newFieldDraft(kind)])}
        >
          <PlusIcon />
          {text.add[kind]}
        </Button>
      </div>
      <p id={hintId} className="m-0 text-caption text-subtle-foreground">
        {hint}
      </p>
    </fieldset>
  );
}
