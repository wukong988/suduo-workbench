import { useQueryClient } from "@tanstack/react-query";
import type { AttentionItemDto, AttentionResponse } from "@suduo/client-contracts";
import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { attentionQuery } from "./queries.js";

/**
 * 卡片上直接处理审批（需求 R12，手机端适配技术设计第六节）：
 * 「我的工作」与 `/attention` 共用同一份判定、提交逻辑与展示组件。
 * 是否允许直接批准完全以服务端给出的 `directAction === "approve"` 与 `approvalId` 为准，前端不自行判断审批种类。
 */
export type DirectApprovalItem = AttentionItemDto & {
  directAction: "approve";
  approvalId: string;
};

export type DirectApprovalDecision = "accept" | "decline";

export function canDirectApprove(item: AttentionItemDto): item is DirectApprovalItem {
  return item.directAction === "approve" && typeof item.approvalId === "string" && item.approvalId.length > 0;
}

/** 超过该长度或超过 3 行的摘要默认折叠并给「展开 / 收起」开关，短摘要完整展示。 */
const LONG_SUMMARY_CHARS = 140;
const LONG_SUMMARY_LINES = 3;

/** 服务端返回表示该审批已经处理过或不再等待中的错误码。 */
const ALREADY_HANDLED_APPROVAL_CODES = new Set<string>([
  "APPROVAL_ALREADY_DECIDED",
  "APPROVAL_NOT_PENDING",
]);

export function isLongAttentionSummary(summary: string): boolean {
  const trimmed = summary.trim();
  if (trimmed.length > LONG_SUMMARY_CHARS) return true;
  return trimmed.split("\n").length > LONG_SUMMARY_LINES;
}

export function useDirectApproval() {
  const queryClient = useQueryClient();
  const t = useT();
  const [pendingById, setPendingById] = useState<Record<string, DirectApprovalDecision>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  const decide = useCallback(
    async (item: AttentionItemDto, decision: DirectApprovalDecision): Promise<void> => {
      if (!canDirectApprove(item)) return;
      if (inFlightRef.current.has(item.id)) return;
      inFlightRef.current.add(item.id);
      setPendingById((current) => ({ ...current, [item.id]: decision }));
      const removeCardOptimistically = async (): Promise<void> => {
        await queryClient.cancelQueries({ queryKey: attentionQuery.queryKey });
        queryClient.setQueryData<AttentionResponse>(attentionQuery.queryKey, (previous) => {
          if (previous === undefined) return previous;
          const items = previous.items.filter((entry) => entry.id !== item.id);
          return { items, count: items.length };
        });
      };
      try {
        await api.decideApproval(item.approvalId, decision);
        // 成功后先取消在途 attention 查询再乐观移除当前卡片，随后重取与服务端状态保持一致。
        await removeCardOptimistically();
        void queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey });
      } catch (cause) {
        const failure = classifyFailure(cause);
        if (failure.code !== null && ALREADY_HANDLED_APPROVAL_CODES.has(failure.code)) {
          await removeCardOptimistically();
          showMessage(t.myWork.attention.direct.alreadyHandled, "info");
        } else {
          showMessage(t.myWork.attention.direct.failed(failure.message), "error");
        }
        void queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey });
      } finally {
        inFlightRef.current.delete(item.id);
        setPendingById((current) => {
          if (!(item.id in current)) return current;
          const next = { ...current };
          delete next[item.id];
          return next;
        });
      }
    },
    [queryClient, t],
  );

  const pendingDecision = useCallback(
    (itemId: string): DirectApprovalDecision | null => pendingById[itemId] ?? null,
    [pendingById],
  );

  return { pendingDecision, decide };
}

/** 审批摘要（命令 / 路径）：默认完整展示，超长时先显示 3 行并允许展开查看全文。 */
export function ExpandableSummary({
  summary,
  codeStyle = false,
  className,
}: {
  summary: string;
  codeStyle?: boolean;
  className?: string;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const trimmed = summary.trim();
  if (trimmed === "") return null;
  const expandable = isLongAttentionSummary(trimmed);

  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <div
        data-testid="attention-card-summary"
        className={cn(
          "whitespace-pre-wrap [overflow-wrap:anywhere]",
          codeStyle
            ? "rounded-sm border border-border bg-code-bg px-2.5 py-2 font-mono text-caption text-foreground"
            : "text-small text-muted-foreground",
          expandable && !expanded && "line-clamp-3",
        )}
      >
        {trimmed}
      </div>
      {expandable ? (
        <button
          type="button"
          data-testid="attention-summary-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="self-start rounded-xs px-1 py-0.5 text-caption font-medium text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:px-2"
        >
          {expanded ? t.myWork.attention.direct.collapse : t.myWork.attention.direct.expand}
        </button>
      ) : null}
    </div>
  );
}

/** 卡片上的「拒绝」「批准」按钮组：高 ≥ 44px，处理中按钮转圈并禁用防重复点击。 */
export function DirectApprovalActions({
  item,
  pending,
  onDecide,
  layout = "full",
}: {
  item: DirectApprovalItem;
  pending: DirectApprovalDecision | null;
  onDecide(item: DirectApprovalItem, decision: DirectApprovalDecision): void;
  layout?: "full" | "inline";
}) {
  const t = useT();
  const busy = pending !== null;
  const full = layout === "full";

  return (
    <div
      className={cn(full ? "flex w-full items-center gap-2.5" : "flex shrink-0 items-center gap-2")}
      data-testid="attention-direct-actions"
    >
      <Button
        type="button"
        variant="secondary"
        loading={pending === "decline"}
        disabled={busy}
        data-testid="attention-direct-decline"
        data-approval-id={item.approvalId}
        className={cn("min-h-11", full ? "flex-1 text-body" : "px-4 text-small")}
        onClick={() => onDecide(item, "decline")}
      >
        {t.myWork.attention.direct.decline}
      </Button>
      <Button
        type="button"
        variant="primary"
        loading={pending === "accept"}
        disabled={busy}
        data-testid="attention-direct-approve"
        data-approval-id={item.approvalId}
        className={cn("min-h-11", full ? "flex-1 text-body" : "px-4 text-small")}
        onClick={() => onDecide(item, "accept")}
      >
        {t.myWork.attention.direct.approve}
      </Button>
    </div>
  );
}
