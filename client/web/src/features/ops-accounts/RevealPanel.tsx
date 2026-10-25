import type { OpsRevealResponseDto } from "@suduo/client-contracts";
import { CopyIcon, EyeOffIcon, InfoIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { Button } from "@/components/ui/button";

/**
 * 查看密码（需求 D6、4.3）的显示：现取的凭据、还剩几秒、复制；SSH 私钥按多行显示，有口令另起一行；顶上写明「这次查看已记录」。
 * 只负责显示：明文存在哪、什么时候清掉（到点、点隐藏、换视图、这一行没了、页签卸载）由父级（OpsAccountsTab）管。
 * 出现时焦点移进来（读屏念到「这次查看已记录」，键盘能直接点复制）。
 */
export function OpsRevealPanel({ reveal, secondsLeft, onHide }: { reveal: OpsRevealResponseDto; secondsLeft: number; onHide(): void }) {
  const t = useT();
  const text = t.opsAccounts.reveal;
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panelRef.current?.focus();
  }, [reveal.usageId]);

  const copy = (what: string, value: string) => {
    void navigator.clipboard
      .writeText(value)
      .then(() => showMessage(text.copied(what), "success"))
      .catch(() => showMessage(text.copyFailed, "warning"));
  };

  const secret = reveal.secret;
  const fields: Array<{ id: "password" | "privateKey" | "passphrase"; label: string; value: string; multiline: boolean }> =
    secret === null
      ? []
      : "privateKey" in secret
        ? [
            { id: "privateKey", label: text.privateKey, value: secret.privateKey, multiline: true },
            ...(secret.passphrase === undefined || secret.passphrase === "" ? [] : [{ id: "passphrase" as const, label: text.passphrase, value: secret.passphrase, multiline: false }]),
          ]
        : [{ id: "password", label: text.password, value: secret.password, multiline: false }];

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="region"
      aria-label={text.recorded}
      className="mt-2 flex flex-col gap-2 rounded-md border border-warning/40 bg-warning-soft/40 px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="ops-reveal-panel"
      data-account-id={reveal.accountId}
    >
      <div className="flex flex-wrap items-center gap-2 text-caption">
        <span className="inline-flex items-center gap-1 font-medium text-foreground" data-testid="ops-reveal-recorded">
          <InfoIcon className="size-3.5 text-warning" aria-hidden="true" />
          {text.recorded}
        </span>
        <span className="text-subtle-foreground" data-testid="ops-reveal-countdown" aria-live="off">
          {text.hideIn(secondsLeft)}
        </span>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onHide} data-testid="ops-reveal-hide">
          <EyeOffIcon />
          {text.hide}
        </Button>
      </div>
      {fields.length === 0 ? (
        <p className="m-0 text-small text-muted-foreground" data-testid="ops-reveal-empty">{text.noSecret}</p>
      ) : (
        fields.map((field) => (
          <div key={field.id} className="flex items-start gap-2">
            <span className="w-20 shrink-0 pt-1 text-caption text-subtle-foreground">{field.label}</span>
            {field.multiline ? (
              <pre
                className="m-0 max-h-40 min-w-0 flex-1 overflow-auto rounded-sm bg-code-bg px-2 py-1.5 font-mono text-caption whitespace-pre text-foreground select-all"
                data-testid="ops-reveal-value"
                data-field={field.id}
              >
                {field.value}
              </pre>
            ) : (
              <code
                className="min-h-7 min-w-0 flex-1 rounded-sm bg-code-bg px-2 py-1 font-mono text-small break-all text-foreground select-all"
                data-testid="ops-reveal-value"
                data-field={field.id}
              >
                {field.value}
              </code>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={text.copy(field.label)}
              title={text.copy(field.label)}
              onClick={() => copy(field.label, field.value)}
              data-testid="ops-reveal-copy"
              data-field={field.id}
            >
              <CopyIcon />
            </Button>
          </div>
        ))
      )}
    </div>
  );
}
