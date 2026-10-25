import type { OpsRevealResponseDto, OpsTestConnectionResultDto } from "@suduo/client-contracts";
import type { OpsAccountDto } from "@suduo/cloud-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DatabaseIcon, EyeIcon, HistoryIcon, InfoIcon, MoreHorizontalIcon, PencilIcon, PlugZapIcon, PlusIcon, TerminalSquareIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { api, type RequirementsProjectDto } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, InlineError, RegionError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { formatDateTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { isNotFound, projectAccessOf } from "../project-members/access.js";
import { useCloudFeatureState } from "../requirements/cloud-features.js";
import { UserAvatar } from "../requirements/components/UserAvatar.js";
import { Banner } from "@/components/ui/banner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { EnvironmentBadge, KindBadge } from "./badges.js";
import { lastTouchedAt, opsTargetLabel, opsTransportState, touchedSecret } from "./logic.js";
import { OpsAccountDialog, OpsNotes } from "./OpsAccountDialog.js";
import { OpsAssignDialog } from "./OpsAssignDialog.js";
import { OpsUsageView } from "./OpsUsageView.js";
import { opsAccountKeys, opsAccountsQuery, opsTransportQuery } from "./queries.js";
import { OpsRevealPanel } from "./RevealPanel.js";

type View = "accounts" | "usage";

/**
 * 项目设置 › 运维账号（团队运维账号 4.1–4.5、十一节草图；技术设计 4.7）：
 * - 管理员视角：全部账号（类型、名称、环境徽标、只读、目标、被分配者、密码状态），新建 / 修改 / 分配 / 测试连接 / 删除，查看密码；
 * - 成员视角：只有分配给自己的账号，只能查看密码；
 * - 「使用记录」是页内的子视图（管理员看全部、成员看自己的）；
 * - 页顶固定写两句提示；云端是明文 HTTP 且没放开时写明运维账号不可用、凭据字段与查看密码置灰；放开了 HTTP 时持续警示（K13）；
 * - 较早的云端（健康检查没有 ops_accounts_v1，或接口不存在）：只提示升级云端。
 * 不加任何新的拒绝：置灰以云端 transport 为准，其余一律以云端的回应为准（ADR-0004）。
 */
export function OpsAccountsTab({ project, meId }: { project: RequirementsProjectDto; meId: string | null }) {
  const t = useT();
  const text = t.opsAccounts;
  const queryClient = useQueryClient();
  const access = projectAccessOf(project);
  const feature = useCloudFeatureState("ops_accounts_v1");
  // 云端明确没声明 ops_accounts_v1 才当旧云端；连不上、测不到时照样去读（读不到就照实报错，不误报「云端较旧」）。
  const legacy = access.legacyCloud || (feature.known && !feature.supported);
  const enabled = !feature.pending && !legacy;
  const accounts = useQuery({ ...opsAccountsQuery(project.id), enabled });
  const transport = useQuery({ ...opsTransportQuery, enabled });
  const [view, setView] = useState<View>("accounts");
  const [usageAccount, setUsageAccount] = useState<string | null>(null);
  const [editing, setEditing] = useState<OpsAccountDto | "new" | null>(null);
  const [assigning, setAssigning] = useState<OpsAccountDto | null>(null);
  const [removing, setRemoving] = useState<OpsAccountDto | null>(null);
  // 确认框关闭动画期间 removing 已清空：标题与收回告知用打开时记下的那个账号，不闪成空。
  const [removeShown, setRemoveShown] = useState<OpsAccountDto | null>(null);
  const [reveals, setReveals] = useState<ReadonlyMap<string, OpsRevealResponseDto>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ accountId: string; failure: Failure } | null>(null);
  const [testResults, setTestResults] = useState<ReadonlyMap<string, OpsTestConnectionResultDto>>(new Map());

  if (feature.pending) return <Loading />;
  if (legacy || accounts.data?.legacy === true) {
    return (
      <p className="m-0 flex items-start gap-2 rounded-md bg-muted px-3 py-2.5 text-small text-muted-foreground" data-testid="ops-accounts-legacy">
        <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>{text.tab.legacy}</span>
      </p>
    );
  }
  if (accounts.isPending) return <Loading />;
  if (accounts.isError) {
    if (isNotFound(accounts.error)) {
      return <p className="m-0 py-4 text-small text-muted-foreground" data-testid="ops-accounts-not-member">{text.tab.notMember}</p>;
    }
    const loadFailure = classifyFailure(accounts.error);
    return <RegionError kind={loadFailure.kind} message={text.tab.loadFailed(loadFailure.message)} busy={accounts.isFetching} onRetry={() => void accounts.refetch()} />;
  }

  const items = accounts.data.items;
  const isAdmin = access.myRole === "admin";
  const transportState = opsTransportState(transport.data);
  const credentialsBlocked = transportState === "blocked";

  const run = async (key: string, accountId: string, work: () => Promise<void>) => {
    setBusy(key);
    setFailure(null);
    try {
      await work();
    } catch (cause) {
      setFailure({ accountId, failure: classifyFailure(cause) });
    } finally {
      setBusy(null);
    }
  };
  // 换到使用记录时把显示着的密码一并清掉：不在看不见的地方留着。
  const changeView = (next: View) => {
    setReveals(new Map());
    setView(next);
  };
  const refreshProject = () => queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(project.id) });
  const reveal = (account: OpsAccountDto) =>
    void run(`reveal:${account.id}`, account.id, async () => {
      const revealed = await api.revealOpsAccount(account.id);
      setReveals((current) => new Map(current).set(account.id, revealed));
      // 云端记了一条「查看密码」，查看次数也变了。
      void refreshProject();
    });
  const hideReveal = (accountId: string) =>
    setReveals((current) => {
      if (!current.has(accountId)) return current;
      const next = new Map(current);
      next.delete(accountId);
      return next;
    });
  const test = (account: OpsAccountDto) =>
    void run(`test:${account.id}`, account.id, async () => {
      const result = await api.testOpsConnection({ accountId: account.id });
      setTestResults((current) => new Map(current).set(account.id, result));
      if (result.secretSource === "saved") void refreshProject();
    });
  const remove = (account: OpsAccountDto) =>
    void run(`remove:${account.id}`, account.id, async () => {
      await api.deleteOpsAccount(account.id);
      hideReveal(account.id);
      await refreshProject();
      showMessage(text.remove.removed(account.name), "success");
    });

  return (
    <div className="flex flex-col gap-3" data-testid="ops-accounts-tab" data-view={view} data-my-role={access.myRole} data-transport={transportState}>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 flex-1 text-small font-semibold">{isAdmin ? text.tab.heading(items.length) : text.tab.mineHeading(items.length)}</h3>
        <SegmentedControl<View>
          size="sm"
          aria-label={text.tab.viewsLabel}
          data-testid="ops-accounts-view"
          value={view}
          onValueChange={changeView}
          options={[
            { value: "accounts", label: text.tab.viewAccounts },
            { value: "usage", label: text.tab.viewUsage },
          ]}
        />
        {isAdmin && view === "accounts" ? (
          <Button size="sm" variant="secondary" onClick={() => setEditing("new")} data-testid="ops-account-create">
            <PlusIcon />
            {text.tab.create}
          </Button>
        ) : null}
      </div>
      {transportState === "blocked" ? (
        <Banner tone="danger" data-testid="ops-transport-blocked">{text.tab.transportBlocked}</Banner>
      ) : transportState === "http" ? (
        <Banner tone="warning" data-testid="ops-transport-http">{text.tab.transportHttp}</Banner>
      ) : null}
      <div data-testid="ops-accounts-notes">
        <OpsNotes />
      </div>
      {isAdmin ? null : <p className="m-0 text-caption text-muted-foreground" data-testid="ops-accounts-member-note">{text.tab.memberNote}</p>}

      {view === "usage" ? (
        <OpsUsageView projectId={project.id} accounts={items} isAdmin={isAdmin} accountFilter={usageAccount} onAccountFilter={setUsageAccount} />
      ) : items.length === 0 ? (
        <p className="m-0 py-4 text-small text-muted-foreground" data-testid="ops-accounts-empty">{isAdmin ? text.tab.emptyAdmin : text.tab.emptyMember}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0" aria-label={isAdmin ? text.tab.heading(items.length) : text.tab.mineHeading(items.length)}>
          {items.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              isAdmin={isAdmin}
              credentialsBlocked={credentialsBlocked}
              busy={busy}
              revealed={reveals.get(account.id) ?? null}
              testResult={testResults.get(account.id) ?? null}
              failure={failure?.accountId === account.id ? failure.failure : null}
              onReveal={() => reveal(account)}
              onHideReveal={() => hideReveal(account.id)}
              onEdit={() => setEditing(account)}
              onAssign={() => setAssigning(account)}
              onTest={() => test(account)}
              onUsage={() => {
                setUsageAccount(account.id);
                changeView("usage");
              }}
              onRemove={() => {
                setRemoveShown(account);
                setRemoving(account);
              }}
            />
          ))}
        </ul>
      )}

      <OpsAccountDialog
        projectId={project.id}
        target={editing}
        credentialsBlocked={credentialsBlocked}
        onOpenChange={(open) => !open && setEditing(null)}
        onSaved={(account, created) => {
          setEditing(null);
          showMessage(created ? text.form.created(account.name) : text.form.saved(account.name), "success");
        }}
      />
      <OpsAssignDialog projectId={project.id} account={assigning} meId={meId} onOpenChange={(open) => !open && setAssigning(null)} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={text.remove.title(removing?.name ?? removeShown?.name ?? "")}
        description={<RemoveDescription account={removing ?? removeShown} />}
        confirmLabel={text.remove.confirm}
        onConfirm={() => {
          if (removing !== null) remove(removing);
        }}
      />
    </div>
  );
}

function Loading() {
  const text = useT().opsAccounts.tab;
  return (
    <p className="m-0 flex items-center gap-2 py-4 text-small text-subtle-foreground">
      <Spinner size="sm" />
      {text.loading}
    </p>
  );
}

/** 删除确认的说明：删除的后果（需求 4.2 / 技术设计 4.8），以及谁拿到过当前这版密码（收回告知）。 */
function RemoveDescription({ account }: { account: OpsAccountDto | null }) {
  const t = useT();
  const touched = (account?.assignees ?? []).filter(touchedSecret);
  return (
    <span className="flex flex-col gap-2" data-testid="ops-remove-description">
      <span>{t.opsAccounts.remove.description}</span>
      {touched.length === 0 ? null : (
        <span className="flex flex-col gap-0.5 rounded-sm bg-warning-soft px-2 py-1.5 text-foreground" data-testid="ops-remove-revoke">
          {touched.map((assignee) => {
            const last = lastTouchedAt(assignee);
            return (
              <span key={assignee.user.id} data-testid="ops-revoke-line" data-user-id={assignee.user.id}>
                {t.opsAccounts.revoke.line(assignee.user.displayName, assignee.revealCount, assignee.useCount, last === null ? null : formatDateTime(last))}
              </span>
            );
          })}
        </span>
      )}
    </span>
  );
}

function AccountRow({
  account,
  isAdmin,
  credentialsBlocked,
  busy,
  revealed,
  testResult,
  failure,
  onReveal,
  onHideReveal,
  onEdit,
  onAssign,
  onTest,
  onUsage,
  onRemove,
}: {
  account: OpsAccountDto;
  isAdmin: boolean;
  credentialsBlocked: boolean;
  busy: string | null;
  revealed: OpsRevealResponseDto | null;
  testResult: OpsTestConnectionResultDto | null;
  failure: Failure | null;
  onReveal(): void;
  onHideReveal(): void;
  onEdit(): void;
  onAssign(): void;
  onTest(): void;
  onUsage(): void;
  onRemove(): void;
}) {
  const t = useT();
  const text = t.opsAccounts.row;
  const secretState = account.secretUnreadable ? "unreadable" : account.secretSet ? "set" : "unset";
  const KindIcon = account.kind === "mysql" ? DatabaseIcon : TerminalSquareIcon;
  const target = opsTargetLabel(account.kind, { ...account.connection, database: account.kind === "mysql" ? (account.connection.database ?? null) : null });
  return (
    <li
      className="flex flex-col border-b border-border py-2.5 last:border-b-0"
      data-testid="ops-account-row"
      data-account-id={account.id}
      data-kind={account.kind}
      data-environment={account.environment}
      data-secret={secretState}
    >
      <div className="flex items-start gap-3">
        <KindIcon className="mt-0.5 size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-small font-medium text-foreground" data-testid="ops-account-name">{account.name}</span>
            <KindBadge kind={account.kind} />
            <EnvironmentBadge environment={account.environment} />
            {account.kind === "mysql" && account.readOnly ? <Badge variant="primary" data-testid="ops-account-read-only">{text.readOnly}</Badge> : null}
          </div>
          <span className="truncate font-mono text-caption text-muted-foreground" data-testid="ops-account-target" title={target}>{target}</span>
          {account.note === "" ? null : <p className="m-0 line-clamp-2 text-caption break-words text-muted-foreground" data-testid="ops-account-note">{account.note}</p>}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption">
            <span className={secretState === "unreadable" ? "text-danger" : secretState === "unset" ? "text-warning" : "text-subtle-foreground"} data-testid="ops-account-secret" data-state={secretState}>
              {secretState === "unreadable" ? text.secretUnreadable : secretState === "set" ? text.secretSet : text.secretUnset}
            </span>
            {isAdmin ? <Assignees account={account} /> : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="secondary"
            loading={busy === `reveal:${account.id}`}
            disabled={credentialsBlocked || revealed !== null}
            {...(credentialsBlocked ? { disabledReason: text.revealBlocked } : {})}
            onClick={onReveal}
            data-testid="ops-account-reveal"
          >
            <EyeIcon />
            {text.reveal}
          </Button>
          {isAdmin ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={text.rowMenu(account.name)}
                  loading={busy === `test:${account.id}` || busy === `remove:${account.id}`}
                  data-testid="ops-account-more"
                >
                  <MoreHorizontalIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44" data-testid="ops-account-actions">
                <DropdownMenuItem onSelect={onEdit} data-testid="ops-account-edit">
                  <PencilIcon />
                  {text.edit}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onAssign} data-testid="ops-account-assign">
                  <UsersIcon />
                  {text.assign}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onTest} data-testid="ops-account-test">
                  <PlugZapIcon />
                  {text.test}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onUsage} data-testid="ops-account-usage">
                  <HistoryIcon />
                  {text.usage}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="danger" onSelect={onRemove} data-testid="ops-account-remove">
                  <Trash2Icon />
                  {text.remove}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
      {revealed === null ? null : <OpsRevealPanel reveal={revealed} onHide={onHideReveal} />}
      {testResult === null ? null : (
        <p
          className={testResult.outcome === "failed" ? "m-0 mt-1.5 text-caption break-words text-danger" : "m-0 mt-1.5 text-caption break-words text-success"}
          role="status"
          data-testid="ops-account-test-result"
          data-outcome={testResult.outcome}
        >
          {testResult.message}
        </p>
      )}
      {failure === null ? null : (
        <div className="mt-1.5">
          <InlineError kind={failure.kind}>{failure.message}</InlineError>
        </div>
      )}
    </li>
  );
}

/** 被分配者（管理员视角）：名字；当前这版密码到过他电脑上的，悬停可见查看 / 取用次数。 */
function Assignees({ account }: { account: OpsAccountDto }) {
  const text = useT().opsAccounts.row;
  const assignees = account.assignees ?? [];
  if (assignees.length === 0) return <span className="text-subtle-foreground" data-testid="ops-account-assignees" data-count="0">{text.noAssignees}</span>;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5" data-testid="ops-account-assignees" data-count={String(assignees.length)}>
      <span className="text-subtle-foreground">{text.assignedTo}</span>
      {assignees.map((assignee) => (
        <span
          key={assignee.user.id}
          className="inline-flex items-center gap-1 text-foreground"
          title={text.assigneeStats(assignee.revealCount, assignee.useCount)}
          data-testid="ops-account-assignee"
          data-user-id={assignee.user.id}
          data-reveal-count={String(assignee.revealCount)}
        >
          <UserAvatar user={assignee.user} size="sm" />
          {assignee.user.displayName}
        </span>
      ))}
    </span>
  );
}
