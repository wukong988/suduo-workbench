import type { OpsAccountKind, OpsEnvironment, OpsUsageStatus } from "@suduo/cloud-contracts";
import { DatabaseIcon, ShieldAlertIcon, TerminalSquareIcon } from "lucide-react";
import { useT } from "../../i18n/provider.js";
import { Badge } from "@/components/ui/badge";

const ENVIRONMENT_VARIANTS = { prod: "danger", test: "warning", dev: "neutral" } as const;

/** 环境徽标：生产醒目（危险色 + 图标），测试用警示色，开发用中性色（需求 D5「界面与确认卡上醒目显示」）。 */
export function EnvironmentBadge({ environment }: { environment: OpsEnvironment }) {
  const t = useT();
  return (
    <Badge variant={ENVIRONMENT_VARIANTS[environment]} className={environment === "prod" ? "font-semibold" : undefined} data-testid="ops-environment-badge" data-environment={environment}>
      {environment === "prod" ? <ShieldAlertIcon aria-hidden="true" /> : null}
      {t.opsAccounts.environments[environment]}
    </Badge>
  );
}

/** 类型徽标（MySQL / SSH）。 */
export function KindBadge({ kind }: { kind: OpsAccountKind }) {
  const t = useT();
  return (
    <Badge variant="outline" data-testid="ops-kind-badge" data-kind={kind}>
      {kind === "mysql" ? <DatabaseIcon aria-hidden="true" /> : <TerminalSquareIcon aria-hidden="true" />}
      {t.opsAccounts.kinds[kind]}
    </Badge>
  );
}

const STATUS_VARIANTS = { started: "primary", succeeded: "success", failed: "danger", rejected: "warning", declined: "neutral" } as const;

/** 使用记录的状态徽标。 */
export function UsageStatusBadge({ status }: { status: OpsUsageStatus }) {
  const t = useT();
  return (
    <Badge variant={STATUS_VARIANTS[status]} data-testid="ops-usage-status">
      {t.opsAccounts.usage.statuses[status]}
    </Badge>
  );
}
