import type { OpsAccountDto } from "@suduo/cloud-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon, InfoIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { FormDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { formatDateTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { projectMembersQuery } from "../project-members/queries.js";
import { UserAvatar } from "../requirements/components/UserAvatar.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { lastTouchedAt, unassignNotices } from "./logic.js";
import { opsAccountKeys } from "./queries.js";

/**
 * 分配（团队运维账号 4.2；技术设计 4.5）：从项目成员里多选（可以分给自己），整份替换。云端跳过不在项目里的人
 * 并回 `skippedUserIds`，这里照实告知（不拒绝，ADR-0004）。取消勾选的人里，当前这版密码到过他电脑上的（查看或取用过），
 * 在保存前写明次数与最近时间，建议改密码（R13：只告知不阻止）。
 */
export function OpsAssignDialog({
  projectId,
  account,
  meId,
  onOpenChange,
}: {
  projectId: string;
  account: OpsAccountDto | null;
  meId: string | null;
  onOpenChange(open: boolean): void;
}) {
  const t = useT();
  const text = t.opsAccounts.assign;
  const queryClient = useQueryClient();
  const members = useQuery({ ...projectMembersQuery(projectId), enabled: account !== null });
  const initialIds = (value: OpsAccountDto | null) => new Set((value?.assignees ?? []).map((assignee) => assignee.user.id));
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => initialIds(account));
  const [openedFor, setOpenedFor] = useState(account);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  if (openedFor !== account) {
    setOpenedFor(account);
    setSelected(initialIds(account));
    setFailure(null);
  }
  const initial = initialIds(account);
  const dirty = selected.size !== initial.size || [...selected].some((id) => !initial.has(id));
  const people =
    members.data === undefined || members.data.legacy
      ? []
      : members.data.items.map((member) => ({ id: member.userId, displayName: member.displayName, loginName: member.loginName as string | undefined }));
  // 分配里有、名单里没有的人（名单刚变过）：照样列出，可以取消。
  const stale = (account?.assignees ?? [])
    .filter((assignee) => !people.some((person) => person.id === assignee.user.id))
    .map((assignee) => ({ id: assignee.user.id, displayName: assignee.user.displayName, loginName: undefined }));
  const rows = [...people, ...stale];
  const notices = account === null ? [] : unassignNotices(account, selected);
  // 列表还是成员视角的形状（没有分配）：多半是角色刚变、正在重取。这时保存会把原有分配整份清掉，先不让存。
  const staleShape = account !== null && account.assignees === undefined;

  const toggle = (userId: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(userId);
      else next.delete(userId);
      return next;
    });

  const save = async () => {
    if (account === null || staleShape) return;
    if (!dirty) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    setFailure(null);
    try {
      const response = await api.putOpsAccountAssignments(account.id, [...selected]);
      await queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(projectId) });
      const skipped = response.skippedUserIds.map((id) => rows.find((person) => person.id.toLowerCase() === id.toLowerCase())?.displayName ?? id);
      if (skipped.length > 0) showMessage(text.skipped(skipped), "warning");
      else showMessage(text.saved(account.name), "success");
      onOpenChange(false);
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormDialog open={account !== null} onOpenChange={onOpenChange} title={account === null ? "" : text.title(account.name)} description={text.description} hasUnsavedChanges={dirty}>
      <div className="flex flex-col gap-3" data-testid="ops-assign-dialog">
        <p className="m-0 flex items-start gap-2 rounded-md bg-muted px-3 py-2 text-caption text-muted-foreground" data-testid="ops-assign-client-notice">
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {text.clientNotice}
        </p>
        {members.isPending ? (
          <p className="m-0 flex items-center gap-2 text-small text-subtle-foreground">
            <Spinner size="sm" />
            {text.loading}
          </p>
        ) : members.isError ? (
          <InlineError kind={classifyFailure(members.error).kind}>{text.loadFailed(classifyFailure(members.error).message)}</InlineError>
        ) : rows.length === 0 ? (
          <p className="m-0 text-small text-muted-foreground">{text.empty}</p>
        ) : (
          <ul className="m-0 flex max-h-72 list-none flex-col overflow-y-auto rounded-md border border-border p-0">
            {rows.map((person) => (
              <li key={person.id} className="border-b border-border last:border-b-0">
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted" data-testid="ops-assign-member" data-user-id={person.id}>
                  <Checkbox
                    data-testid="ops-assign-check"
                    checked={selected.has(person.id)}
                    onCheckedChange={(checked) => toggle(person.id, checked === true)}
                    aria-label={person.displayName}
                  />
                  <UserAvatar user={{ id: person.id, displayName: person.displayName }} />
                  <span className="min-w-0 flex-1 truncate text-small text-foreground">
                    {person.displayName}
                    {person.id === meId ? <span className="text-subtle-foreground">{text.you}</span> : null}
                  </span>
                  {person.loginName === undefined ? null : <span className="font-mono text-caption text-subtle-foreground">{person.loginName}</span>}
                </label>
              </li>
            ))}
          </ul>
        )}
        {notices.length === 0 ? null : (
          <div className="flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-small text-foreground" role="status" data-testid="ops-assign-revoke">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="flex min-w-0 flex-col gap-1">
              <span className="font-medium">{text.unassignHeading}</span>
              <ul className="m-0 flex list-disc flex-col gap-0.5 pl-4">
                {notices.map((assignee) => {
                  const last = lastTouchedAt(assignee);
                  return (
                    <li key={assignee.user.id} data-testid="ops-revoke-line" data-user-id={assignee.user.id}>
                      {t.opsAccounts.revoke.line(assignee.user.displayName, assignee.revealCount, assignee.useCount, last === null ? null : formatDateTime(last))}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
        {staleShape ? <p className="m-0 text-caption text-subtle-foreground" data-testid="ops-assign-stale">{text.staleShape}</p> : null}
        {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={() => onOpenChange(false)}>
            {text.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            loading={saving}
            disabled={staleShape}
            {...(staleShape ? { disabledReason: text.staleShape } : {})}
            onClick={() => void save()}
            data-testid="ops-assign-save"
          >
            {text.save}
          </Button>
        </div>
      </div>
    </FormDialog>
  );
}
