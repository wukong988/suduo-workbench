import type { OpsRevealResponseDto, OpsTestConnectionResultDto } from "@suduo/client-contracts";
import type { OpsAccountDto } from "@suduo/cloud-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DatabaseIcon, EyeIcon, HistoryIcon, InfoIcon, MoreHorizontalIcon, PencilIcon, PlugZapIcon, PlusIcon, TerminalSquareIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type RequirementsProjectDto } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, InlineError, RegionError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { useTouchDevice } from "../../app/touch.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { formatDateTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { isNotFound, projectAccessOf } from "../project-members/access.js";
import { useCloudFeatureState } from "../requirements/cloud-features.js";
import { UserAvatar } from "../requirements/components/UserAvatar.js";
import { Banner } from "@/components/ui/banner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuSeparator, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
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

/** 云端没给显示时长时按 30 秒（需求 D6）。 */
const REVEAL_FALLBACK_SECONDS = 30;

/** 正在显示的密码：明文与到点的时刻（只在这个页签的状态里，不进查询缓存、不落浏览器存储）。 */
interface ShownSecret {
  reveal: OpsRevealResponseDto;
  until: number;
}

/**
 * 项目设置 › 运维账号（团队运维账号 4.1–4.5、十一节草图；技术设计 4.7）：
 * - 管理员视角：全部账号（类型、名称、环境徽标、只读、目标、证书 / 指纹是否固定、被分配者、密码状态），新建 / 修改 / 分配 /
 *   测试连接 / 删除，查看密码；成员视角：只有分配给自己的账号，只能查看密码；列表的形状随角色变，角色进查询键。
 * - 「使用记录」是页内的子视图（管理员看全部、成员看自己的）。
 * - 页顶固定写两句提示；传输按云端 transport：明文且没放开时写明不可用、查看密码置灰；放开了 HTTP 时持续警示；
 *   还没确认 / 确认不了时表单里的凭据字段置灰、给「重试」（K13）。
 * - 较早的云端（明确没声明 ops_accounts_v1，或接口不存在）：只提示升级云端。
 * - 查看密码的明文由这里管：到点、点隐藏、换到使用记录、这一行没了（取消分配 / 删除）时立即清掉；请求还在路上时换了视图或
 *   页签卸载，回来的明文不写进状态。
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
  const accounts = useQuery({ ...opsAccountsQuery(project.id, access.myRole), enabled });
  const transport = useQuery({ ...opsTransportQuery, enabled });
  const [view, setView] = useState<View>("accounts");
  const [usageAccount, setUsageAccount] = useState<string | null>(null);
  const [editing, setEditing] = useState<OpsAccountDto | "new" | null>(null);
  const [assigning, setAssigning] = useState<OpsAccountDto | null>(null);
  const [removing, setRemoving] = useState<OpsAccountDto | null>(null);
  // 确认框关闭动画期间 removing 已清空：标题与收回告知用打开时记下的那个账号，不闪成空。
  const [removeShown, setRemoveShown] = useState<OpsAccountDto | null>(null);
  const [reveals, setReveals] = useState<ReadonlyMap<string, ShownSecret>>(new Map());
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ accountId: string; failure: Failure } | null>(null);
  const [testResults, setTestResults] = useState<ReadonlyMap<string, OpsTestConnectionResultDto>>(new Map());
  // 换视图、卸载时加一：之前发出、还没回来的查看密码请求作废（回来的明文不写进状态）。
  const revealGeneration = useRef(0);
  useEffect(
    () => () => {
      revealGeneration.current += 1;
    },
    [],
  );

  // 有密码在显示时每秒走一次：倒计时与到点清掉。
  const showing = reveals.size > 0;
  useEffect(() => {
    if (!showing) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [showing]);
  useEffect(() => {
    if ([...reveals.values()].some((shown) => shown.until <= now)) {
      setReveals((current) => new Map([...current].filter(([, shown]) => shown.until > Date.now())));
    }
  }, [now, reveals]);
  // 这一行没了（取消分配、删除、我不再能看）：它的明文立即清掉。
  const items = accounts.data !== undefined && !accounts.data.legacy ? accounts.data.items : null;
  useEffect(() => {
    if (items === null) return;
    const ids = new Set(items.map((account) => account.id));
    setReveals((current) => ([...current.keys()].every((id) => ids.has(id)) ? current : new Map([...current].filter(([id]) => ids.has(id)))));
  }, [items]);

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
  if (accounts.isError || items === null) {
    if (isNotFound(accounts.error)) {
      return <p className="m-0 py-4 text-small text-muted-foreground" data-testid="ops-accounts-not-member">{text.tab.notMember}</p>;
    }
    const loadFailure = classifyFailure(accounts.error);
    return <RegionError kind={loadFailure.kind} message={text.tab.loadFailed(loadFailure.message)} busy={accounts.isFetching} onRetry={() => void accounts.refetch()} />;
  }

  const isAdmin = access.myRole === "admin";
  const transportState = opsTransportState(transport.data, transport.isPending ? "pending" : transport.isError ? "error" : "success");
  const retryTransport = () => void transport.refetch();

  const run = async (key: string, accountId: string, work: () => Promise<void>, describe: (message: string) => string = (message) => message) => {
    setBusy(key);
    setFailure(null);
    try {
      await work();
    } catch (cause) {
      const problem = classifyFailure(cause);
      setFailure({ accountId, failure: { ...problem, message: describe(problem.message) } });
    } finally {
      setBusy(null);
    }
  };
  // 换到使用记录时把显示着的密码一并清掉：不在看不见的地方留着。
  const changeView = (next: View) => {
    revealGeneration.current += 1;
    setReveals(new Map());
    setView(next);
  };
  const refreshProject = () => queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(project.id) });
  const reveal = (account: OpsAccountDto) => {
    const generation = revealGeneration.current;
    void run(
      `reveal:${account.id}`,
      account.id,
      async () => {
        const revealed = await api.revealOpsAccount(account.id);
        // 云端记了一条「查看密码」，查看次数也变了。
        void refreshProject();
        if (generation !== revealGeneration.current) return;
        const seconds = revealed.displaySeconds > 0 ? revealed.displaySeconds : REVEAL_FALLBACK_SECONDS;
        setReveals((current) => new Map(current).set(account.id, { reveal: revealed, until: Date.now() + seconds * 1_000 }));
      },
      text.reveal.failed,
    );
  };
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
          className="max-md:w-full"
          value={view}
          onValueChange={changeView}
          options={[
            { value: "accounts", label: text.tab.viewAccounts },
            { value: "usage", label: text.tab.viewUsage },
          ]}
        />
        {isAdmin && view === "accounts" ? (
          <Button size="sm" variant="secondary" className="max-md:min-h-11 max-md:w-full" onClick={() => setEditing("new")} data-testid="ops-account-create">
            <PlusIcon />
            {text.tab.create}
          </Button>
        ) : null}
      </div>
      {transportState === "blocked" ? (
        <Banner tone="danger" data-testid="ops-transport-blocked">{text.tab.transportBlocked}</Banner>
      ) : transportState === "http" ? (
        <Banner tone="warning" data-testid="ops-transport-http">{text.tab.transportHttp}</Banner>
      ) : transportState === "unknown" ? (
        <Banner
          tone="warning"
          data-testid="ops-transport-unknown"
          actions={
            <Button size="sm" variant="secondary" loading={transport.isFetching} onClick={retryTransport} data-testid="ops-transport-retry">
              {text.tab.transportRetry}
            </Button>
          }
        >
          {text.tab.transportUnknown(transport.error === null ? "" : classifyFailure(transport.error).message)}
        </Banner>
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
          {items.map((account) => {
            const shown = reveals.get(account.id) ?? null;
            return (
              <AccountRow
                key={account.id}
                account={account}
                isAdmin={isAdmin}
                revealBlocked={transportState === "blocked"}
                busy={busy}
                revealed={shown === null ? null : { reveal: shown.reveal, secondsLeft: Math.max(1, Math.ceil((shown.until - now) / 1_000)) }}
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
            );
          })}
        </ul>
      )}

      <OpsAccountDialog
        projectId={project.id}
        target={editing}
        transport={{ state: transportState, retry: retryTransport }}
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
  revealBlocked,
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
  /** 云端是明文且没放开：查看密码置灰（云端本来也会拒绝）。 */
  revealBlocked: boolean;
  busy: string | null;
  revealed: { reveal: OpsRevealResponseDto; secondsLeft: number } | null;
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
  // 证书 / 指纹：MySQL 固定了证书就写明（之后只走加密连接并核对）；SSH 还没有指纹时写明它连不了。
  const pinning =
    account.kind === "mysql"
      ? account.connection.tlsFingerprint !== undefined
        ? { state: "pinned", label: text.tlsPinned }
        : account.connection.tls === "required"
          ? { state: "required", label: text.tlsRequired }
          : null
      : account.connection.hostKeyFingerprint === undefined
        ? { state: "missing", label: text.sshNoFingerprint }
        : null;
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
              {secretState === "unreadable" ? (isAdmin ? text.secretUnreadable : text.secretUnreadableMember) : secretState === "set" ? text.secretSet : text.secretUnset}
            </span>
            {pinning === null ? null : (
              <span className={pinning.state === "missing" ? "text-warning" : "text-subtle-foreground"} data-testid="ops-account-pinning" data-state={pinning.state}>
                {pinning.label}
              </span>
            )}
            {isAdmin ? <Assignees account={account} /> : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            loading={busy === `reveal:${account.id}`}
            disabled={revealBlocked || revealed !== null}
            {...(revealBlocked ? { disabledReason: text.revealBlocked } : {})}
            onClick={onReveal}
            data-testid="ops-account-reveal"
          >
            <EyeIcon />
            {text.reveal}
          </Button>
          {isAdmin ? (
            <AdaptiveMenu>
              <AdaptiveMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="max-md:size-11"
                  aria-label={text.rowMenu(account.name)}
                  loading={busy === `test:${account.id}` || busy === `remove:${account.id}`}
                  data-testid="ops-account-more"
                >
                  <MoreHorizontalIcon />
                </Button>
              </AdaptiveMenuTrigger>
              <AdaptiveMenuContent align="end" className="w-44" title={account.name} data-testid="ops-account-actions">
                <AdaptiveMenuItem onSelect={onEdit} data-testid="ops-account-edit">
                  <PencilIcon />
                  {text.edit}
                </AdaptiveMenuItem>
                <AdaptiveMenuItem onSelect={onAssign} data-testid="ops-account-assign">
                  <UsersIcon />
                  {text.assign}
                </AdaptiveMenuItem>
                <AdaptiveMenuItem onSelect={onTest} data-testid="ops-account-test">
                  <PlugZapIcon />
                  {text.test}
                </AdaptiveMenuItem>
                <AdaptiveMenuItem onSelect={onUsage} data-testid="ops-account-usage">
                  <HistoryIcon />
                  {text.usage}
                </AdaptiveMenuItem>
                <AdaptiveMenuSeparator />
                <AdaptiveMenuItem variant="danger" onSelect={onRemove} data-testid="ops-account-remove">
                  <Trash2Icon />
                  {text.remove}
                </AdaptiveMenuItem>
              </AdaptiveMenuContent>
            </AdaptiveMenu>
          ) : null}
        </div>
      </div>
      {revealed === null ? null : <OpsRevealPanel reveal={revealed.reveal} secondsLeft={revealed.secondsLeft} onHide={onHideReveal} />}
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
  // 触屏没有悬停：查看 / 取用次数直接写在名字后面（手机端对等修复 F6）。
  const touchDevice = useTouchDevice();
  const phone = useLayoutTier() === "phone";
  const touch = touchDevice || phone;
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
          {touch ? (
            <span className="text-caption text-subtle-foreground" data-testid="ops-account-assignee-stats">
              {text.assigneeStats(assignee.revealCount, assignee.useCount)}
            </span>
          ) : null}
        </span>
      ))}
    </span>
  );
}
