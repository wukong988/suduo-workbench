import { larkColumnEndKind, type LarkColumnEndKind } from "@suduo/client-contracts";
import type { ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api/client.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { InlineError } from "../../../feedback/components/index.js";
import type { Failure } from "../../../feedback/types.js";
import { useT } from "../../../i18n/provider.js";
import { showMessage } from "../../../ui/message.js";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useCloudFeature } from "../../requirements/cloud-features.js";
import { invalidateLarkData } from "../connection.js";

type Choice = "open" | LarkColumnEndKind;

/**
 * 哪几列算结束（需求「项目记忆、知识库与工作方式」K3 / KB3）：需求走到哪一步只认看板，而 Lark 表的分列是团队自己起的名字——
 * 由项目管理员在这里逐列指定：没结束 / 做完了 / 不做了。没指定过时按列名认（界面写明是认的还是指定的）。
 * 体检、会话里的交付收尾提示、概览页的卡片都按这里的结果。团队服务器比较早、还存不了这一项时不给改。
 * `columns`：看板现在的各列（列名）；没登录 Lark、还没读到时为 null——这时只显示现在的结果，不给改。
 */
export function LarkEndedColumns({ projectId, board, columns, canManage }: { projectId: string; board: ProjectExternalBoardDto; columns: readonly string[] | null; canManage: boolean }) {
  const t = useT();
  const text = t.larkBoard.settings.ended;
  const queryClient = useQueryClient();
  const supported = useCloudFeature("project_playbook_v1");
  const configured = board.fieldMapping.endedColumns;
  const [draft, setDraft] = useState<Record<string, Choice> | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const kindOf = (name: string): Choice => larkColumnEndKind(name, configured) ?? "open";
  // 现在的结果：读得到各列时按各列算；读不到时只能说团队指定过的那些。
  const shown = columns ?? [...(configured?.done ?? []), ...(configured?.cancelled ?? [])];
  const done = shown.filter((name) => kindOf(name) === "done");
  const cancelled = shown.filter((name) => kindOf(name) === "cancelled");
  // 团队指定过的名字在表里找不到了（多半是在 Lark 里改了名）：原来在那一列的行现在按没结束算——要说出来，不能只显示还对得上的。
  const named = [...(configured?.done ?? []), ...(configured?.cancelled ?? [])];
  const missing = columns === null ? [] : named.filter((name) => !columns.some((column) => column.trim() === name));
  const blocked = !canManage ? t.projectMembers.adminOnly : !supported ? text.unsupported : columns === null ? text.needColumns : null;
  // 正在逐列指定。编辑到一半看板的列读不到了（比如 Lark 登录失效）：退回只显示现在的结果，「设置」和不可用的原因照常显示。
  const editing = draft !== null && columns !== null;
  const save = async () => {
    if (draft === null || columns === null) return;
    setSaving(true);
    setFailure(null);
    try {
      // 保存的是整份看板配置：先取团队服务器上最新的一份再合并，不拿手里这份（可能是别人改表、改字段对应之前的）盖回去。
      const latest = (await api.externalBoard(projectId)).board;
      // 这期间别人断开了看板、换了表或换了分列字段：手里这些列名是旧表的，写上去只会全对不上（断开的还会被接回去）。
      // 不存，告诉人、刷新成现在的样子，由人按现在的列重新指定。
      if (latest === null || latest.baseToken !== board.baseToken || latest.tableId !== board.tableId || latest.fieldMapping.column !== board.fieldMapping.column) {
        await invalidateLarkData(queryClient);
        setDraft(null);
        showMessage(text.changedElsewhere, "warning");
        return;
      }
      await api.putExternalBoard(projectId, {
        source: latest.source,
        site: latest.site,
        baseToken: latest.baseToken,
        tableId: latest.tableId,
        viewId: latest.viewId,
        url: latest.url,
        tableName: latest.tableName,
        fieldMapping: {
          ...latest.fieldMapping,
          endedColumns: { done: columns.filter((name) => draft[name] === "done"), cancelled: columns.filter((name) => draft[name] === "cancelled") },
        },
      });
      await invalidateLarkData(queryClient);
      // 体检、概览页的卡片按新的结果重算。
      await queryClient.invalidateQueries({ queryKey: ["project-knowledge", projectId] });
      setDraft(null);
      showMessage(text.saved, "success");
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2.5" data-testid="lark-ended-columns" data-configured={configured === undefined ? "false" : "true"}>
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-small font-medium">{text.title}</span>
          <span className="text-caption text-subtle-foreground">{text.hint}</span>
        </div>
        {!editing ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={blocked !== null}
            {...(blocked === null ? {} : { disabledReason: blocked })}
            onClick={() => setDraft(Object.fromEntries((columns ?? []).map((name) => [name, kindOf(name)])))}
            data-testid="lark-ended-columns-edit"
          >
            {text.edit}
          </Button>
        ) : null}
      </div>
      {!editing ? (
        <p className="m-0 text-caption text-muted-foreground" data-testid="lark-ended-columns-summary">
          {done.length === 0 && cancelled.length === 0
            ? configured === undefined
              ? text.noneGuessed
              : missing.length > 0
                ? text.allMissing
                : text.noneConfigured
            : text.summary(done, cancelled, configured !== undefined)}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {columns.map((name) => (
              <li key={name} className="flex items-center gap-2 max-md:flex-col max-md:items-stretch max-md:gap-1.5 max-md:py-1" data-testid="lark-ended-column" data-name={name} data-kind={draft[name] ?? "open"}>
                <span className="min-w-0 flex-1 truncate text-small">{name}</span>
                <SegmentedControl
                  aria-label={name}
                  size="sm"
                  value={draft[name] ?? "open"}
                  onValueChange={(next) => setDraft((current) => (current === null ? current : { ...current, [name]: next }))}
                  options={[
                    { value: "open", label: text.kinds.open, disabled: saving },
                    { value: "done", label: text.kinds.done, disabled: saving },
                    { value: "cancelled", label: text.kinds.cancelled, disabled: saving },
                  ]}
                />
              </li>
            ))}
          </ul>
          {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
              {text.cancel}
            </Button>
            <Button size="sm" loading={saving} onClick={() => void save()} data-testid="lark-ended-columns-save">
              {text.save}
            </Button>
          </div>
        </div>
      )}
      {!editing && missing.length > 0 ? (
        <p className="m-0 text-caption text-warning" data-testid="lark-ended-columns-missing">
          {text.missing(missing)}
        </p>
      ) : null}
      {!editing && blocked !== null && canManage ? (
        <p className="m-0 text-caption text-subtle-foreground" data-testid="lark-ended-columns-blocked">
          {blocked}
        </p>
      ) : null}
    </div>
  );
}
