import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertTriangleIcon, TableIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../../api/client.js";
import { ConfirmDialog } from "../../../feedback/components/index.js";
import { reportFailure } from "../../../feedback/report.js";
import { Button } from "@/components/ui/button";
import { useT } from "../../../i18n/provider.js";
import { showMessage } from "../../../ui/message.js";
import { useCloudFeature } from "../../requirements/cloud-features.js";
import { invalidateLarkData, useLarkConnection } from "../connection.js";
import { ConnectLarkBoardDialog, type ConnectLarkBoardMode } from "./ConnectLarkBoardDialog.js";
import { LarkEndedColumns } from "./LarkEndedColumns.js";
import { mappingSummary, writeBoardChoice } from "./model.js";
import { allSessionsQuery, flattenSessions } from "../../sessions/session-list.js";
import { externalBoardConfigQuery, externalItemsQuery, larkBoardQuery } from "./queries.js";

/**
 * 项目设置 › Lark 看板（需求 4.2、4.11，线框「已接入时」那一行）：没接时「接入 Lark 看板」；接了显示表名、站点、字段对应与对不上的字段，
 * 可「改字段对应」「换表」「断开」。换表、断开都不因为已有挂载而被拒绝（ADR-0004），操作前说明挂在 Lark 行上的讨论和会话会保留。
 * 云端不支持外部看板（较早的服务器）时整节不显示。
 */
export function LarkBoardSetting({
  projectId,
  onLeave,
  canManage = true,
}: {
  projectId: string;
  onLeave(): void;
  /** 接入、改对应、换表、断开只给项目管理员（项目成员与角色 4.3）：成员视角置灰并写旁注；较早的云端不区分（K11）。 */
  canManage?: boolean;
}) {
  const t = useT();
  const text = t.larkBoard.settings;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const supported = useCloudFeature("external_board_v1");
  const config = useQuery({ ...externalBoardConfigQuery(projectId), enabled: supported });
  const connection = useLarkConnection();
  const board = config.data?.board ?? null;
  // 字段名与对不上的字段从看板数据里取（与需求页共用缓存）；没登录时只显示表名。
  // 只为显示字段名：不轮询（需求页开着时自己每 60 秒刷新），有缓存就用缓存。
  const data = useQuery({
    ...larkBoardQuery(projectId, undefined),
    enabled: board !== null && connection.data?.kind === "signed_in",
    refetchInterval: false,
    staleTime: 5 * 60_000,
  });
  const [dialog, setDialog] = useState<ConnectLarkBoardMode | null>(null);
  const [confirm, setConfirm] = useState<"disconnect" | "change" | null>(null);
  const [busy, setBusy] = useState(false);
  // 换表、断开前告知会保留多少（需求 4.11）：讨论数来自团队服务器上的锚点列表（X5 起带讨论数），会话数是本机挂在 Lark 行上的会话。
  // 只在要确认时取；数不出来（老服务器、取不到）就不写数字。
  const items = useQuery({ ...externalItemsQuery(projectId), enabled: supported && board !== null && confirm !== null });
  // 会话逐页取全再数（X7 复核 L4：只数第一页会少算）；多到取不完时不写数字。
  const sessions = useQuery({ ...allSessionsQuery("active", projectId), enabled: supported && board !== null && confirm !== null, refetchInterval: false });
  const roomCount = items.data === undefined || items.data.items.some((item) => item.roomCount === undefined) ? null : items.data.items.reduce((sum, item) => sum + (item.roomCount ?? 0), 0);
  const sessionCount =
    sessions.data === undefined || sessions.data.pages.some((page) => page.nextCursor !== null)
      ? null
      : flattenSessions(sessions.data).filter((item) => item.externalItem != null).length;

  if (!supported) return null;
  const adminOnly = t.projectMembers.adminOnly;
  const adminOnlyReason = canManage ? {} : { disabledReason: adminOnly };

  const disconnect = async () => {
    setBusy(true);
    try {
      await api.disconnectExternalBoard(projectId);
      // 断开：以 Lark 身份读到的一切整组重读（X7 复核 M3）。
      await invalidateLarkData(queryClient);
      showMessage(text.disconnected, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.failures.disconnect });
    } finally {
      setBusy(false);
    }
  };

  const onSaved = (mode: ConnectLarkBoardMode) => {
    const look = () => {
      writeBoardChoice(projectId, "lark");
      onLeave();
      void navigate({ to: "/p/$projectId/requirements", params: { projectId }, search: { board: "lark" } as never });
    };
    if (mode === "edit") showMessage(t.larkBoard.connect.saved, "success");
    else showMessage(t.larkBoard.connect.connected, "success", { action: { label: t.larkBoard.connect.goLook, onClick: look } });
  };

  const summary = board === null ? null : mappingSummary(board.fieldMapping, data.data?.fields ?? null, t);
  const issues = data.data?.mappingIssues ?? [];
  const issueSlots = [...new Set(issues.map((issue) => t.larkBoard.connect.slots[issue.slot]))].join(t.lark.listSeparator);

  return (
    <section className="flex flex-col gap-2" data-testid="lark-board-setting">
      <div className="flex items-start gap-3 max-md:flex-col max-md:items-stretch">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="m-0 text-small font-semibold">{text.heading}</h3>
          {canManage ? null : (
            <p className="m-0 text-caption text-subtle-foreground" data-testid="lark-board-admin-only">{t.projectMembers.adminOnly}</p>
          )}
          {board === null ? (
            <p className="m-0 text-caption text-muted-foreground">{text.notConnected}</p>
          ) : (
            <>
              <p className="m-0 flex items-center gap-1.5 text-caption text-foreground" data-testid="lark-board-setting-table">
                <TableIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
                <span className="truncate">{text.connected(board.tableName, t.lark.sites[board.site])}</span>
              </p>
              {/* 每一项（「负责人 负责人」）不在中间折行，放不下整项换行。 */}
              <p className="m-0 flex flex-wrap gap-x-1.5 text-caption text-muted-foreground" data-testid="lark-board-setting-mapping">
                <span>{text.mappingLabel}</span>
                {summary === null ? (
                  <span>{text.mappingUnknown}</span>
                ) : (
                  summary.map((part, index) => (
                    <span key={part} className="whitespace-nowrap">
                      {part}
                      {index < summary.length - 1 ? " ·" : ""}
                    </span>
                  ))
                )}
              </p>
              {issues.length === 0 ? null : (
                <p className="m-0 flex items-start gap-1.5 text-caption text-warning" role="status" data-testid="lark-board-setting-issues">
                  <AlertTriangleIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                  <span>{text.issues(issueSlots)}</span>
                </p>
              )}
            </>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-1 max-md:w-full max-md:justify-stretch max-md:gap-2 max-md:[&>button]:min-h-11 max-md:[&>span]:flex-1 max-md:[&>span>button]:min-h-11 max-md:[&>span>button]:w-full">
          {board === null ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={config.isPending || !canManage}
              disabledReason={canManage ? text.loadingConfig : adminOnly}
              onClick={() => setDialog("connect")}
              data-testid="lark-board-connect"
            >
              {text.connect}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="secondary" disabled={!canManage} {...adminOnlyReason} onClick={() => setDialog("edit")} data-testid="lark-board-edit">
                {text.editMapping}
              </Button>
              <Button size="sm" variant="ghost" disabled={!canManage} {...adminOnlyReason} onClick={() => setConfirm("change")} data-testid="lark-board-change">
                {text.changeTable}
              </Button>
              <Button
                size="sm"
                variant="danger-ghost"
                loading={busy}
                disabled={!canManage}
                {...adminOnlyReason}
                onClick={() => setConfirm("disconnect")}
                data-testid="lark-board-disconnect"
              >
                {text.disconnect}
              </Button>
            </>
          )}
        </div>
      </div>
      {/* 哪几列算结束（K3 / KB3）：需求的状态只认看板，Lark 的列名是团队自己起的，由管理员逐列指定。 */}
      {board === null ? null : (
        <LarkEndedColumns
          projectId={projectId}
          board={board}
          columns={data.data === undefined ? null : data.data.columns.flatMap((column) => (column.name === null ? [] : [column.name]))}
          canManage={canManage}
        />
      )}
      <ConnectLarkBoardDialog
        open={dialog !== null}
        onOpenChange={(open) => !open && setDialog(null)}
        projectId={projectId}
        mode={dialog ?? "connect"}
        current={board}
        onSaved={onSaved}
      />
      <ConfirmDialog
        open={confirm === "disconnect"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={text.disconnectConfirm.title}
        description={text.disconnectConfirm.description(roomCount, sessionCount)}
        confirmLabel={text.disconnectConfirm.confirm}
        onConfirm={() => void disconnect()}
      />
      <ConfirmDialog
        open={confirm === "change"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={text.changeTableConfirm.title}
        description={text.changeTableConfirm.description(roomCount, sessionCount)}
        confirmLabel={text.changeTableConfirm.confirm}
        onConfirm={() => setDialog("change")}
      />
    </section>
  );
}
