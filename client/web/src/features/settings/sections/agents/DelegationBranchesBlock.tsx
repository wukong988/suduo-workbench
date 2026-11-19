import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { api } from "../../../../api/client.js";
import { ConfirmDialog } from "../../../../feedback/components/index.js";
import { reportFailure } from "../../../../feedback/report.js";
import { useT } from "../../../../i18n/provider.js";
import { formatDateTime } from "../../../../ui/format.js";
import { SettingsBlock } from "../../components/kit.js";

const branchesKey = ["delegation-branches"] as const;

/**
 * 设置 › AI Agent 总览里的「委派留下的分支」（主理与执行 4.17，R7 / R22）：主理 Agent 派出去的活在独立目录里做，下了结论后
 * 改动收进 SuDuo 建的分支、目录自动清掉。没合回的改动都在这里；不用了勾选删除——没合回的删了找不回来，所以这里要确认。
 * 一条都没有时不显示这一块。
 */
export function DelegationBranchesBlock() {
  const t = useT();
  const text = t.acceptance.branches;
  const queryClient = useQueryClient();
  const branches = useQuery({ queryKey: branchesKey, queryFn: () => api.listDelegationBranches() });
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const items = branches.data?.items ?? [];
  if (items.length === 0) return null;
  const chosen = items.filter((item) => picked.has(item.id) && !item.active);
  const losing = chosen.filter((item) => !item.merged).length;

  const remove = async () => {
    setBusy(true);
    try {
      queryClient.setQueryData(branchesKey, await api.deleteDelegationBranches(chosen.map((item) => item.id)));
      setPicked(new Set());
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failed });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <SettingsBlock
      id="delegation-branches"
      title={text.title}
      description={text.description}
      data-testid="delegation-branches"
      actions={
        <Button variant="secondary" size="sm" disabled={chosen.length === 0} loading={busy} data-testid="delegation-branches-delete" onClick={() => setConfirming(true)}>
          <Trash2Icon />
          {text.remove(chosen.length)}
        </Button>
      }
    >
      <ul className="m-0 mt-3 flex list-none flex-col overflow-hidden rounded-md border border-border p-0">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-2 last:border-b-0" data-testid="delegation-branch" data-branch={item.branch}>
            <Checkbox
              aria-label={text.select(item.branch)}
              disabled={item.active}
              checked={picked.has(item.id) && !item.active}
              onCheckedChange={(checked) =>
                setPicked((current) => {
                  const next = new Set(current);
                  if (checked === true) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-mono text-small text-foreground">{item.branch}</span>
              <span className="truncate text-caption text-subtle-foreground" title={item.task}>
                {item.agentName} · {item.task}
                {item.projectName === null ? "" : ` · ${item.projectName}`}
              </span>
            </div>
            <Badge variant={item.active ? "primary" : item.merged ? "success" : "warning"}>{item.active ? text.inUse : item.merged ? text.merged : text.unmerged}</Badge>
            <span className="shrink-0 text-caption text-muted-foreground">{formatDateTime(item.updatedAt)}</span>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={text.confirmTitle(chosen.length)}
        description={losing > 0 ? text.confirmLoss(losing) : text.confirmSafe}
        confirmLabel={text.confirm}
        onConfirm={() => void remove()}
      />
    </SettingsBlock>
  );
}
